// キオスク端末（ラズパイ）のラッパー。https://{host}/kiosk#k=<デバイスキー>（v1 と同じ URL。端末の設定は変えない）
//   1. デバイスキーを #k= か localStorage から取る（取ったら URL から消す）。
//   2. POST /api/kiosk/resolve で割当先を解決する（同時にデバイスのセッションの Cookie を受け取る）。
//   3. 割当があれば iframe に表示の画面（会場モニター・コメント表示。v2 の URL）を全画面で出す。
//      表示の画面はデバイスのセッションで、割り当てられたトラック・演目だけを見る。
//   4. 15 秒ごとに解決し直し、表示の URL が変われば iframe を貼り替える。割当の変更は表示の画面が Socket
//      （device:assignment）で受けて知らせてくる（postMessage）ので、すぐに解決し直す。
// 仕様: doc/v2/08_devices.md §7
import { api } from './common.js';

const C_KEY = 'ltcs_kiosk_key';
const POLL_MS = 15000;

const frame = document.getElementById('k-frame');
const msg = document.getElementById('k-msg');

const cur = { view: null }; // いま出している URL（無駄な読み直しを避ける）
let failStreak = 0;
let busy = false;

function showMsg(text) {
  msg.textContent = text;
  msg.classList.remove('hidden');
  frame.classList.add('hidden');
}
function showFrame() {
  msg.classList.add('hidden');
  frame.classList.remove('hidden');
}

// キー: #k= を優先（localStorage へ移して URL から消す）。無ければ localStorage
function loadKey() {
  const m = location.hash.match(/[#&]k=([^&]+)/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    try { localStorage.setItem(C_KEY, key); } catch (e) { /* ignore */ }
    history.replaceState(null, '', location.pathname + location.search);
    return key;
  }
  try { return localStorage.getItem(C_KEY) || ''; } catch (e) { return ''; }
}

// 解決の最中に届いた知らせ（割当の変更・開き直し）は捨てずに覚えておき、終わったらもう 1 回解決する
let again = null; // null | { force }
async function resolve(key, { force = false } = {}) {
  if (busy) {
    again = { force: force || !!(again && again.force) };
    return;
  }
  busy = true;
  try {
    await resolveOnce(key, { force });
  } finally {
    busy = false;
  }
  if (again) {
    const next = again;
    again = null;
    resolve(key, next);
  }
}

// 開き直しの指示（表示の画面のセッションが切れた）。解決が通信の失敗でも捨てず、次に解決できたときに開き直す
// （同じ URL のままだと iframe を貼り替えないため、指示を捨てると表示が止まったままになる。2026-12-01 の点検）
let pendingForce = false;

async function resolveOnce(key, { force = false } = {}) {
  if (force) pendingForce = true;
  let data;
  try {
    data = await api('/api/kiosk/resolve', { method: 'POST', body: { key } });
    failStreak = 0;
  } catch (e) {
    if (e.code === 'FORBIDDEN') {
      cur.view = null;
      frame.removeAttribute('src');
      showMsg('この端末のキーは使えません\n管理者にキーの再発行（または端末の有効化）を依頼してください');
      return;
    }
    // 通信の失敗は今の表示を続ける。何も出していなければ案内だけ
    failStreak += 1;
    if (!cur.view && failStreak >= 2) showMsg('サーバに接続できません。再接続中…');
    return;
  }

  if (!data.assigned) {
    cur.view = null;
    pendingForce = false;
    frame.removeAttribute('src');
    const who = [data.deviceId, data.label].filter(Boolean).join(' / ');
    showMsg(`未割り当て\n管理画面でこの端末（${who || 'このデバイス'}）を大会に割り当ててください`);
    return;
  }

  // 流れるコメントの文字サイズ倍率は ?dev=&dm= で初期値として渡す（倍率だけの変更は表示の画面が Socket で受ける）
  const q = new URLSearchParams();
  if (data.deviceId) q.set('dev', data.deviceId);
  if (data.dmScale != null) q.set('dm', String(data.dmScale));
  const src = `${data.view}${data.view.includes('?') ? '&' : '?'}${q.toString()}`;
  if (pendingForce || data.view !== cur.view) {
    cur.view = data.view;
    pendingForce = false;
    frame.src = src;
  }
  showFrame();
}

function main() {
  const key = loadKey();
  if (!key) {
    showMsg('デバイスキーが設定されていません\nURL の末尾に #k=<デバイスキー> を付けて開いてください');
    return;
  }
  // 表示の画面からの知らせ（同じオリジンだけ）: 割当が変わった → 解決し直す。セッションが切れた → 解決し直して開き直す
  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin || !ev.data) return;
    if (ev.data.type === 'ltcs:kiosk-resolve') resolve(key);
    else if (ev.data.type === 'ltcs:kiosk-reload') resolve(key, { force: true });
  });
  resolve(key);
  setInterval(() => resolve(key), POLL_MS);
}

main();
