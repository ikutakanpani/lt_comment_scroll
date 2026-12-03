// PWA の画面側（Service Worker の登録・新しい版の案内・インストールの案内）。仕様: doc/v2/09_portal_pwa.md §4.4・§4.5・§7.3
//   登録するのは利用者の画面（入口・ポータル・アカウント・テナントのホーム・大会・視聴・発表）だけ。会場の機器（キオスク・
//   ステージ画面）・管理画面は登録しない（登録済みの端末で開いても、Service Worker は素通しにする。sw.js）。
//   新しい版が有効になったら（controllerchange）、画面の下に「新しい版があります［更新］」を出す。勝手に再読み込みはしない
//   （配信中・視聴中を止めないため。押したときだけ読み直す）。
import { el } from './common.js';

const DISMISS_KEY = 'ltcs_install_dismissed';
const CHECK_MS = 30 * 60 * 1000;
const installStates = new WeakMap(); // window → { deferred, listeners }

/**
 * インストールの案内（Chrome・Edge）の受け取り。ブラウザの既定の案内は止め、ポータルのボタンから出す。
 * 早く来ることがあるので読み込んだときに付ける（画面の試験はページごとに window が替わるので window ごとに持つ）。
 */
function installState() {
  let st = installStates.get(window);
  if (!st) {
    st = { deferred: null, listeners: new Set() };
    const s = st;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      s.deferred = e;
      for (const fn of s.listeners) fn();
    });
    window.addEventListener('appinstalled', () => {
      s.deferred = null;
      for (const fn of s.listeners) fn();
    });
    installStates.set(window, st);
  }
  return st;
}
installState();

/** ホーム画面・Dock から開いたか */
export function isStandalone() {
  const media = typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
  return !!media || navigator.standalone === true;
}

/** iPhone・iPad（iPadOS は Mac と名乗るのでタッチで見分ける） */
export function isIos(ua = navigator.userAgent, touch = navigator.maxTouchPoints || 0) {
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1);
}

/** macOS の Safari 17 以降（「ファイル → Dock に追加」が使える） */
export function isMacSafari(ua = navigator.userAgent, touch = navigator.maxTouchPoints || 0) {
  if (!/Macintosh/.test(ua) || touch > 1 || !/Safari\//.test(ua) || /Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR/.test(ua)) return false;
  const m = ua.match(/Version\/(\d+)/);
  return !!m && Number(m[1]) >= 17;
}

const reload = () => (typeof window.__navigate === 'function' ? window.__navigate(location.href) : location.reload());

// 投稿欄のある画面（視聴）では、投稿欄にかぶらないよう上に出す。閉じられる（今日のように修正を何度も配信する日もある）
function showUpdate(live) {
  if (document.getElementById('pwa-update')) return;
  const top = !!document.querySelector('.composer');
  const box = el('div', { class: `pwa-update${top ? ' top' : ''}`, attrs: { id: 'pwa-update', role: 'status' } }, [
    el('span', { text: live ? '新しい版があります。配信・視聴が終わってから更新してください。' : '新しい版があります。' }),
    el('button', { class: 'btn small', text: '更新', attrs: { type: 'button' }, on: { click: reload } }),
    el('button', { class: 'btn ghost small', text: '閉じる', attrs: { type: 'button' }, on: { click: () => box.remove() } }),
  ]);
  document.body.appendChild(box);
}

/**
 * Service Worker を登録し、新しい版の案内を出す。
 * @param {{ live?: boolean }} [opts] live: 配信・視聴の画面（「終わってから更新」と添える）
 * @returns {Promise<ServiceWorkerRegistration|null>|null}
 */
export function initPwa({ live = false } = {}) {
  const sw = navigator.serviceWorker;
  if (!sw || typeof sw.register !== 'function') return null;
  // 初めての登録で制御が始まったとき（clients.claim）は案内しない。以後の入れ替わりは新しい版
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (controlled) showUpdate(live);
    controlled = true;
  });
  return sw.register('/sw.js', { scope: '/' }).then((reg) => {
    // 開いたままの画面でも新しい版に気づくよう、画面が見えるようになったときと 30 分ごとに確かめる
    const check = () => { if (typeof reg.update === 'function') reg.update().catch(() => {}); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, CHECK_MS);
    return reg;
  }).catch(() => null);
}

/** ログアウトしたとき: Service Worker にキャッシュの片付けを頼む（念のため。§4.3） */
export function notifyLogout() {
  const c = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (c) c.postMessage({ type: 'logout' });
}

function dismissed() {
  try { return localStorage.getItem(DISMISS_KEY) === '1'; } catch (e) { return false; }
}

/**
 * インストールの案内（ポータル）。対応ブラウザでは「アプリとして追加」のボタン、iOS・macOS の Safari では手順を box に出す。
 * ホーム画面から開いたとき・閉じた後・案内できないブラウザでは出さない。
 */
export function installPrompt(box) {
  if (!box) return;
  const st = installState();
  const render = () => {
    const close = el('button', {
      class: 'btn ghost small', text: '閉じる', attrs: { type: 'button' },
      on: { click: () => { try { localStorage.setItem(DISMISS_KEY, '1'); } catch (e) { /* 保存できなくても閉じる */ } box.dataset.closed = '1'; render(); } },
    });
    let body = null;
    if (isStandalone() || dismissed() || box.dataset.closed === '1') body = null;
    else if (st.deferred) {
      body = [
        el('span', { text: 'アプリとして追加すると、ホーム画面からすぐに開けます。' }),
        el('button', {
          class: 'btn small', text: 'アプリとして追加', attrs: { type: 'button' },
          on: {
            click: async () => {
              const p = st.deferred;
              st.deferred = null;
              if (!p) return;
              p.prompt();
              try { await p.userChoice; } catch (e) { /* 閉じられた */ }
              render();
            },
          },
        }),
        close,
      ];
    } else if (isIos()) {
      body = [el('span', { text: 'ホーム画面に追加するには、共有ボタン（□に↑）を押して「ホーム画面に追加」を選んでください。' }), close];
    } else if (isMacSafari()) {
      body = [el('span', { text: 'Dock に追加するには、Safari のメニューの「ファイル」→「Dock に追加」を選んでください。' }), close];
    }
    box.replaceChildren(...(body || []));
    box.classList.toggle('hidden', !body);
  };
  st.listeners.add(render);
  render();
}
