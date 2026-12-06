// 共通モジュール（v2）: ページの文脈 / API / Socket / テーマ / DOM ヘルパ / リアクション / エラーの文言。
// 仕様: doc/v2/06_api_realtime.md §1（API の決まり）・§3（画面とデータの取り方）・§4（Socket）
//   v1 の「投稿者の Cookie（authorId・authorSecret）」「表示名の Cookie」は廃止（投稿者はログイン・ゲストのセッションで決まる）。

// ---- Cookie（テーマの保存だけに使う）----
export function getCookie(name) {
  const escaped = name.replace(/([.$?*|{}()[\]\\/+^])/g, '\\$1');
  const m = document.cookie.match('(?:^|; )' + escaped + '=([^;]*)');
  return m ? decodeURIComponent(m[1]) : null;
}

export function setCookie(name, value) {
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
}

// ---- ページの文脈（URL から）----
//   /t/{tenant}/{event}/tr/{track}/{page} … トラック（オンエアに追従）
//   /t/{tenant}/{event}/p/{program}/{page} … 演目を指定
//   /t/{tenant}/{event}/{page}             … 大会（moderation など）
export function pageContext(pathname = location.pathname) {
  let parts;
  try {
    parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch (e) {
    return null;
  }
  if (parts[0] !== 't' || parts.length < 3) return null;
  const ctx = { tenant: parts[1], event: parts[2], track: null, program: null, page: null };
  if (parts[3] === 'tr' && parts[4]) {
    ctx.track = parts[4];
    ctx.page = parts[5] || null;
  } else if (parts[3] === 'p' && parts[4]) {
    ctx.program = parts[4];
    ctx.page = parts[5] || null;
  } else {
    ctx.page = parts[3] || null;
  }
  const e = encodeURIComponent;
  ctx.apiBase = `/api/t/${e(ctx.tenant)}/e/${e(ctx.event)}`;
  ctx.pageBase = `/t/${e(ctx.tenant)}/${e(ctx.event)}`;
  ctx.trackPage = (trackSlug, page) => `${ctx.pageBase}/tr/${e(trackSlug)}/${page}`;
  ctx.programPage = (programId, page) => `${ctx.pageBase}/p/${e(programId)}/${page}`;
  return ctx;
}

/** 別のページへ移る（画面の試験は window.__navigate で受け取る。jsdom は移動しないため） */
/**
 * サイト名（サーバの設定。無ければ既定の名前）。サーバが画面を配るときに <meta name="application-name"> へ入れる
 * （src/http/site.js。09 §7.11）。タブの題名を組み立てるときは、これを使う（既定の名前を直に書かない）。
 */
export const SITE_NAME = (typeof document !== 'undefined' && (document.querySelector('meta[name="application-name"]') || {}).content) || 'LT Comment Scroll';

export function navigate(url) {
  if (typeof window.__navigate === 'function') return window.__navigate(url);
  location.href = url;
  return undefined;
}

/**
 * サーバが返した行き先を、同じオリジンのパスに限る（外のサイトになるものは fallback へ）。
 * 戻り先（returnTo）はサーバが確かめて返すが、ログインの直後に外へ移らないよう、画面の側でも確かめる
 * （2026-12-01 の点検: 「/..//evil.example」が、たどった後に「//evil.example」になって通っていた）。
 */
export function localPath(url, fallback = '/portal') {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) return fallback;
  let u;
  try {
    u = new URL(url, location.origin);
  } catch (e) {
    return fallback;
  }
  const out = u.pathname + u.search + u.hash;
  if (u.origin !== location.origin || out.startsWith('//') || out.includes('\\')) return fallback;
  return out;
}

/**
 * ホーム画面に追加して開いた iPhone・iPad か。外部のページへ移るとログインが戻らないことがあり（03 §9.2）、
 * ほかのアプリに切り替えると配信が止まる（Safari では続く。09 §4.6）。
 */
export function standaloneIos() {
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches);
  return ios && standalone;
}

// ---- 別のウィンドウで使う道具の画面（09 §3.1）----
//   会場コントロール（control）: トラックごとに 1 つ（一括プレビューと同じ形。Stream Deck をつないだまま、ほかの画面へ移れる）。
//   モデレーションは今の画面で開く（2026-12-01 に一度別のウィンドウにしたが、利用者の判断で戻した）。
//   ウィンドウの名前は、種類ごとの接頭辞とパスから作る（大文字小文字は区別しない）。
export const TOOL_WINDOWS = Object.freeze({
  control: Object.freeze({ prefix: 'ltcs_ctl_', features: 'width=1280,height=860' }),
  // 演者映像のカメラ入力（トラックごとに 1 つ。小さいウィンドウ。開いていれば前に出すだけ＝送出を切らない。14 §5.1）
  camera: Object.freeze({ prefix: 'ltcs_cam_', features: 'width=420,height=520' }),
});
function toolWindow(kind) {
  const w = TOOL_WINDOWS[kind];
  if (!w) throw new Error(`未知のウィンドウの種類: ${kind}`);
  return w;
}

/** タッチが主の端末（スマホ・タブレット）か。PC（マウス）では道具の画面を別のウィンドウにする。
 *  幅では決めない（PC で狭く並べたウィンドウもウィンドウのまま扱う） */
export function isTouchDevice() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
}

/** 道具の画面のウィンドウの名前（kind は TOOL_WINDOWS の種類。パスから作る。大文字小文字は区別しない） */
export function toolWindowName(path, kind = 'control') {
  return `${toolWindow(kind).prefix}${String(path).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
}

/** 会場コントロールのウィンドウの名前 */
export function controlWindowName(path) {
  return toolWindowName(path, 'control');
}

/**
 * 道具の画面を開く。PC は種類とパスごとのウィンドウで開き、もう開いていれば前に出すだけ
 * （読み込み直さないので、会場コントロールの Stream Deck の接続が切れない）。タッチの端末・ポップアップが止められたときは今の画面で開く。
 */
export function openToolWindow(href, kind = 'control') {
  const spec = toolWindow(kind);
  const u = new URL(href, location.href);
  const target = u.pathname + u.search;
  if (isTouchDevice()) return navigate(target);
  let w = null;
  try { w = window.open('', toolWindowName(u.pathname, kind), spec.features); } catch (e) { w = null; }
  if (!w) return navigate(target);
  let current = null;
  try { current = w.location.href; } catch (e) { current = null; } // 読めない（ほかのオリジン）ときは移す
  const same = !!current && current !== 'about:blank'
    && new URL(current, location.href).pathname.toLowerCase() === u.pathname.toLowerCase();
  if (!same) w.location.href = target;
  try { w.focus(); } catch (e) { /* 前に出せなくてもよい */ }
  return w;
}

/** 会場コントロールを開く（トラックごとのウィンドウ） */
export function openControl(href) {
  return openToolWindow(href, 'control');
}

/** リンクを押したら openToolWindow で開く（Ctrl・⌘・Shift・Alt・ホイールは、ブラウザのふつうの動きに任せる） */
export function bindToolLink(a, kind = 'control') {
  toolWindow(kind); // 種類の誤りは組み立てるときに分かるように
  a.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openToolWindow(a.getAttribute('href'), kind);
  });
  return a;
}

/** 会場コントロールへのリンク（bindToolLink の会場コントロール） */
export function bindControlLink(a) {
  return bindToolLink(a, 'control');
}

/** ログイン画面へ（戻り先はいまのページ）。 */
export function loginUrl() {
  return `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
}

// ---- テーマ（ダーク/ライト、Cookie 共有・全画面共通）----
const C_THEME = 'ltcs_theme';
export function getTheme() { return getCookie(C_THEME) === 'dark' ? 'dark' : 'light'; }
export function applyTheme(theme) {
  const t = theme || getTheme();
  document.documentElement.setAttribute('data-theme', t);
  // 明示的に選択されたテーマのみ Cookie 保存（未選択は既定＝ライトのまま）
  if (theme) setCookie(C_THEME, theme);
}
export function toggleTheme() {
  const next = getTheme() === 'light' ? 'dark' : 'light';
  applyTheme(next);
  return next;
}
// ヘッダ等に置くトグルボタンを生成（押すとテーマ反転しラベル更新）
export function makeThemeToggle(className = 'theme-toggle') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.title = 'ダーク/ライト切替';
  btn.setAttribute('aria-label', '明るい表示・暗い表示の切り替え');
  const sync = () => { btn.textContent = getTheme() === 'light' ? '🌙' : '☀️'; };
  sync();
  btn.addEventListener('click', () => { toggleTheme(); sync(); });
  return btn;
}

// ---- REST API ----
// 状態を変える要求には Content-Type: application/json と X-LTCS: 1 を付ける（CSRF の対策。06 §1）。
// body はオブジェクトでも文字列でもよい。失敗は Error（code・status・details 付き）。
export async function api(path, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body !== undefined && body !== null && typeof body !== 'string') body = JSON.stringify(body);
  if (method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    headers['X-LTCS'] = '1';
    if (body === undefined || body === null) body = '{}';
  }
  let res;
  try {
    res = await fetch(path, { method, headers, body, credentials: 'same-origin' });
  } catch (e) {
    // 通信の失敗（電波が切れた・サーバに届かない）。画面は「つながりません」と出せるよう status 0 にする
    const err = new Error('通信に失敗しました。電波の良い場所で、もう一度お試しください。');
    err.code = 'NETWORK';
    err.status = 0;
    throw err;
  }
  let data = {};
  try { data = await res.json(); } catch (e) { /* 本文なし */ }
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || `サーバの応答が正しくありません（${res.status}）。少し待ってからお試しください。`);
    err.code = (data.error && data.error.code) || `HTTP_${res.status}`;
    err.status = res.status;
    err.details = data.error && data.error.details;
    throw err;
  }
  return data;
}

// ---- Socket ----
// socket.io クライアントは /socket.io/socket.io.js（global io）から読み込む。
//   サーバが切った（セッションの失効・権限の変更。直前に session:ended）ときは、少し待って繋ぎ直す
//   （権限を取り直す）。接続を断られた（UNAUTHENTICATED）ときはログインへ。
export function connectSocket({ onUnauthenticated } = {}) {
  // eslint-disable-next-line no-undef
  const s = io({ transports: ['websocket', 'polling'] });
  s.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') setTimeout(() => s.connect(), 1000 + Math.random() * 1000);
  });
  // キオスクの表示の画面: 割当が変わったら、外側のキオスク（kiosk.js）に解決し直してもらう（08 §7）
  s.on('device:assignment', () => {
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'ltcs:kiosk-resolve' }, location.origin);
  });
  let retryMs = 2000;
  s.on('connect', () => { retryMs = 2000; });
  s.on('connect_error', (e) => {
    if (!e || e.message !== 'UNAUTHENTICATED') {
      // サーバに断られた（DB の一時的な失敗など）: socket.io は自分ではつなぎ直さない（active が偽）ので、間をあけてつなぎ直す
      if (!s.active) {
        setTimeout(() => { if (!s.connected) s.connect(); }, retryMs + Math.random() * 1000);
        retryMs = Math.min(retryMs * 2, 60000);
      }
      return;
    }
    // キオスクの中（デバイスのセッションが切れた）: ログインではなく、キオスクに解決し直して開き直してもらう
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'ltcs:kiosk-reload' }, location.origin);
      return;
    }
    if (onUnauthenticated) onUnauthenticated();
    else location.href = loginUrl();
  });
  return s;
}

/**
 * 送って応答を待つ。応答が無ければ { error: { code: 'TIMEOUT' } }。
 * socket.io の timeout() を使う: 時間切れになった要求は送信待ちから外れる（切れている間に押した投稿が、つながり直したときに
 * 後から送られて二重になる・会場の流れとずれて流れるのを防ぐ。09 §4.7）。
 */
export function ask(socket, event, payload = {}, timeoutMs = 10000) {
  if (socket && typeof socket.timeout === 'function') {
    return new Promise((resolve) => {
      socket.timeout(timeoutMs).emit(event, payload, (err, res) => {
        if (err) resolve({ error: { code: 'TIMEOUT', message: '応答がありません' } });
        else resolve(res || { error: { code: 'INTERNAL' } });
      });
    });
  }
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ error: { code: 'TIMEOUT', message: '応答がありません' } });
    }, timeoutMs);
    if (t && typeof t.unref === 'function') t.unref(); // Node（画面の試験）でプロセスを引き止めない
    socket.emit(event, payload, (res) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(res || { error: { code: 'INTERNAL' } });
    });
  });
}

/** 大会の中身（大会・トラック・演目・自分・権限）。06 §2.3 */
export function loadEvent(ctx) {
  return api(ctx.apiBase);
}

// ---- 時刻整形 ----
export function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}
const pad2 = (n) => String(n).padStart(2, '0');
/** 日付と時刻（例 2026/11/30（月）10:00）。大会の日時のように、日をまたいで見る表示に使う */
export function fmtWhen(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}）${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** 期間（同じ日なら終わりは時刻だけ）。どちらも無ければ空 */
export function fmtPeriod(start, end) {
  if (!start && !end) return '';
  if (!start) return `〜 ${fmtWhen(end)}`;
  if (!end) return `${fmtWhen(start)} 〜`;
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  return `${fmtWhen(start)} 〜 ${sameDay ? fmtTime(end) : fmtWhen(end)}`;
}
/** コメントの時刻: 今日なら時刻だけ、ほかの日は月日も（過去の大会のコメントが今日の時刻に見えないように） */
export function fmtStamp(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
/**
 * 画面を消さない（会場モニター・コメント表示・発表）。Screen Wake Lock に対応したブラウザだけ。
 * 画面が裏に回ると外れるので、見えるようになったら取り直す。
 */
export function keepScreenOn() {
  const wl = typeof navigator !== 'undefined' && navigator.wakeLock;
  if (!wl || typeof wl.request !== 'function') return;
  const take = () => { if (document.visibilityState === 'visible') wl.request('screen').catch(() => {}); };
  document.addEventListener('visibilitychange', take);
  take();
}
/** コメントの印の表示名（サーバが決めた c.badge。09 §7.13） */
export const BADGE_LABELS = { presenter: '発表者', staff: '運営', guest: 'ゲスト' };
/** コメントの印（名前の横の小さな札）。印の無いコメントは null */
export function badgeOf(c) {
  const label = c && BADGE_LABELS[c.badge];
  return label ? el('span', { class: `c-badge c-badge-${c.badge}`, text: label }) : null;
}
/**
 * 投稿者の短い ID（09 §7.14）。投稿者の鍵（c.author。大会ごとの値）の先頭 4 バイトを 16 進 8 文字にしたもの。
 * 同じ大会の中で、同じ人のコメントは同じ ID になる（大会をまたぐと変わる）。鍵の無いコメント（退会した人など）は null
 */
export function authorIdOf(c) {
  const k = c && typeof c.author === 'string' ? c.author : '';
  if (!/^[A-Za-z0-9_-]{8,}$/.test(k)) return null;
  try {
    const bin = atob(k.slice(0, 8).replace(/-/g, '+').replace(/_/g, '/'));
    return [...bin].slice(0, 4).map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return null;
  }
}
/** 投稿者の ID の表示（名前の横の小さな字「ID:a1b2c3d4」）。ID の無いコメントは null */
export function authorIdTag(c) {
  const id = authorIdOf(c);
  return id ? el('span', { class: 'c-aid', text: `ID:${id}` }) : null;
}

/** Enter で送る欄: 日本語入力の変換を確定する Enter では送らない（Chrome などは isComposing、Safari は keyCode 229） */
export const isEnterKey = (e) => e.key === 'Enter' && !e.isComposing && e.keyCode !== 229;
/** 並べ替え用の時刻（ISO 文字列・数値のどちらでも） */
export const timeOf = (ts) => (typeof ts === 'number' ? ts : Date.parse(ts) || 0);

/**
 * 操作の結果の知らせ（node は .alert）。画面の下に重ねて出す（ページの下の方で押しても見える）。押すと消える。
 * 成功は 5 秒・失敗は 15 秒で消える。返す関数は (text, bad = true)。
 */
export function toaster(node) {
  node.classList.add('toast');
  let timer = null;
  node.addEventListener('click', () => node.classList.add('hidden'));
  return (text, bad = true) => {
    clearTimeout(timer);
    node.textContent = text || '';
    node.classList.toggle('hidden', !text);
    node.classList.toggle('bad', !!bad);
    if (text) timer = setTimeout(() => node.classList.add('hidden'), bad ? 15000 : 5000);
  };
}

// ---- DOM ヘルパ（テキストは textContent で安全に挿入）----
export function el(tag, opts = {}, children = []) {
  const node = document.createElement(tag);
  if (opts.class) node.className = opts.class;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
  if (opts.on) for (const [k, v] of Object.entries(opts.on)) node.addEventListener(k, v);
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

// ---- 小さなメニュー（行の「…」・リアクションの選び。09 §3.3）----
//   ボタンの下に出し、外を押す・Esc・項目を押すと閉じる。1 つの画面に同時に 1 つだけ（画面の試験は 1 つのプロセスで
//   いくつもの document を開くので、開いているメニューは document ごとに持つ）。
const menus = new WeakMap();
export function closeMenu(doc = document) {
  const m = menus.get(doc);
  if (!m) return;
  menus.delete(doc);
  m.cleanup();
  m.node.remove();
}
/**
 * @param {HTMLElement} anchor 押されたボタン（この下に出す）
 * @param {({label: string, onClick: () => void, danger?: boolean, on?: boolean, attrs?: object}|null)[]} items
 * @param {{label?: string, className?: string}} [opts]
 */
export function popMenu(anchor, items, { label = '操作', className = '' } = {}) {
  const doc = anchor.ownerDocument;
  const wasOpen = menus.get(doc);
  closeMenu(doc);
  if (wasOpen && wasOpen.anchor === anchor) return null; // 同じボタンをもう一度押したら閉じるだけ
  const node = doc.createElement('div');
  node.className = `popmenu ${className}`.trim();
  node.setAttribute('role', 'menu');
  node.setAttribute('aria-label', label);
  for (const it of items) {
    if (!it) continue;
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `pm-item${it.danger ? ' danger' : ''}${it.on ? ' on' : ''}`;
    b.setAttribute('role', 'menuitem');
    if (it.attrs) for (const [k, v] of Object.entries(it.attrs)) b.setAttribute(k, v);
    b.textContent = it.label;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu(doc);
      it.onClick();
    });
    node.appendChild(b);
  }
  doc.body.appendChild(node);
  const r = anchor.getBoundingClientRect();
  const vw = doc.documentElement.clientWidth || 360;
  const vh = doc.documentElement.clientHeight || 640;
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  const left = Math.max(8, Math.min(r.right - w, vw - w - 8));
  let top = r.bottom + 4;
  if (top + h > vh - 8) top = Math.max(8, r.top - h - 4);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  const off = (e) => { if (!node.contains(e.target) && e.target !== anchor) closeMenu(doc); };
  const esc = (e) => {
    if (e.key !== 'Escape') return;
    closeMenu(doc);
    anchor.focus();
  };
  const cleanup = () => {
    doc.removeEventListener('pointerdown', off, true);
    doc.removeEventListener('keydown', esc, true);
    doc.defaultView.removeEventListener('resize', closeAll);
  };
  const closeAll = () => closeMenu(doc);
  doc.addEventListener('pointerdown', off, true);
  doc.addEventListener('keydown', esc, true);
  doc.defaultView.addEventListener('resize', closeAll);
  menus.set(doc, { node, anchor, cleanup });
  const first = node.querySelector('button');
  if (first) first.focus({ preventScroll: true });
  return node;
}
/** 「…」のボタン（押すと items() の項目のメニュー） */
export function moreButton(items, label = '操作') {
  return el('button', {
    class: 'more-btn', text: '…', attrs: { type: 'button', 'aria-label': label, 'aria-haspopup': 'menu', title: label },
    on: { click: (e) => popMenu(e.currentTarget, typeof items === 'function' ? items() : items, { label }) },
  });
}

// ---- 配信画質プリセット。サーバの設定（streamQuality: lite/standard/high）と一致させる ----
// 発表者画面が WebRTC publish 時に適用する（width/height: 画面共有の取得解像度 /
// fps: フレームレート / maxBitrate: 送出ビットレート[bps]）。音声は配信しない（映像トラックのみ）。
export const STREAM_QUALITY_PRESETS = [
  { value: 'lite', label: '軽量（1080p・3.5Mbps・24fps）', width: 1920, height: 1080, fps: 24, maxBitrate: 3_500_000 },
  { value: 'standard', label: '標準（1080p・6Mbps・24fps）', width: 1920, height: 1080, fps: 24, maxBitrate: 6_000_000 },
  // 高画質も 24fps（2026-12-07。利用者の指示。前は 30fps。コマ数を上げず、ビットレートだけ上げる）
  { value: 'high', label: '高画質（1080p・8Mbps・24fps）', width: 1920, height: 1080, fps: 24, maxBitrate: 8_000_000 },
];
export function streamQualityPreset(value) {
  return STREAM_QUALITY_PRESETS.find((p) => p.value === value) || STREAM_QUALITY_PRESETS[1];
}

// ---- 配信のトークン（発行はサーバ。中継サーバは演目ごと。06 §2.6・W7）----
//   応答 { url, token, room, … }。room（と url）で映像の切替（ダブルバッファ）を見分ける。
export function fetchPublishToken(programId) {
  return api('/api/livekit/publish-token', { method: 'POST', body: { programId } });
}
export function fetchViewToken(target) {
  return api('/api/livekit/view-token', { method: 'POST', body: target });
}

// ---- リアクション種別（絵文字・ラベル）。サーバの REACTION_TYPES と一致させる ----
export const REACTIONS = [
  { type: 'like', emoji: '👍', label: 'いいね' },
  { type: 'smile', emoji: '😄', label: '笑顔' },
  { type: 'cry', emoji: '😢', label: '泣き' },
  { type: 'surprise', emoji: '😲', label: 'びっくり' },
  { type: 'praise', emoji: '🎉', label: '賞賛' },
];

// リアクション集計（種別→件数）を表示用の配列 [{ type, emoji, label, count }] にする。
// types（種別の配列）を渡すとその種別だけ、省略時は件数 1 以上の全種別を返す（REACTIONS の順）。
export function reactionEntries(reactions, types) {
  const out = [];
  for (const r of REACTIONS) {
    const count = (reactions && reactions[r.type]) || 0;
    if (types ? types.includes(r.type) : count > 0) out.push({ ...r, count });
  }
  return out;
}
// リアクションの合計件数（既知の種別のみ）
export function reactionTotal(reactions) {
  let n = 0;
  for (const r of REACTIONS) n += (reactions && reactions[r.type]) || 0;
  return n;
}

// エラーコード → 日本語メッセージ（コードはサーバと同じ。06 §1）
export const ERROR_MESSAGES = {
  UNAUTHENTICATED: 'ログインしてください。',
  FORBIDDEN: 'この操作はできません。',
  NOT_FOUND: '見つかりません（削除された可能性があります）。',
  VIDEO_CLOSED: '映像は会場でご覧ください。',
  MEMBERSHIP_PENDING: 'テナント管理者の承認を待っています。',
  TENANT_SUSPENDED: 'このテナントは停止中です。',
  VALIDATION_ERROR: '入力に誤りがあります。',
  CONFLICT: '状態が変わっていました。取り直してください。',
  RATE_LIMITED: '操作が速すぎます。少し待ってください。',
  NG_WORD: '使えない言葉が含まれているため投稿できません。',
  PROGRAM_CLOSED: 'この演目のコメントの受付は終了しました。',
  COMMENT_HIDDEN: '非表示のコメントは操作できません。',
  PROGRAM_LIVE: '配信中のため変更できません。',
  PRESENTER_EDIT_OFF: 'この演目の題名・説明は、発表者が編集できない設定です。',
  MEDIA_SERVER_UNAVAILABLE: '中継サーバが使えません（停止中か未割当です。管理者にお問い合わせください）。',
  PREVIEW_UNCONFIGURED: 'プレビュー変換が設定されていません。',
  TIMEOUT: 'サーバの応答がありません。',
  INTERNAL: 'サーバでエラーが発生しました。',
};

export function errorMessage(code) {
  return ERROR_MESSAGES[code] || 'エラーが発生しました。';
}

