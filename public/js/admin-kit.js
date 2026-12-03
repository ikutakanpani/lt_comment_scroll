// 管理画面（サーバ管理・テナント管理・大会管理）の共通の部品。仕様: doc/v2/09_portal_pwa.md §2.12・§7.2
//   画面の JS は、ここで作った部品を並べるだけにする（文言・形をそろえる）。テキストは必ず textContent で入れる（el）。
//   キー・リンクなど「表示は 1 回」のものは showOnce で出す（閉じたら二度と出せない）。
import { el, errorMessage, moreButton, toaster } from './common.js';

// 入力の誤りの項目名（サーバの details のキー → 画面の欄の名前）。知らないキーは理由だけを出す
const FIELD_NAMES = {
  name: '名前', title: '題名', slug: 'URL の名前', description: '説明', startsAt: '開始', endsAt: '終了', timezone: 'タイムゾーン',
  nickname: 'ニックネーム', email: 'メールアドレス', label: '名前', word: 'NG 語', speakerLabel: '発表者の表示名',
  scheduledAt: '予定の時刻', durationMin: '持ち時間', trackId: 'トラック', mediaServerId: '中継サーバ', defaultMediaServerId: '既定の中継サーバ',
  wsUrl: '接続 URL', apiUrl: 'API URL', apiKey: 'API Key', apiSecret: 'API Secret', fallbackUrl: '互換モードの受け口',
  maxLivePrograms: '同時配信の目安', note: 'メモ', expiresAt: '有効期限', expiresInDays: '有効期間', maxUses: '使える回数',
  approvalMode: '参加の承認', iotNumber: 'IoT 番号', iotNumbers: 'IoT 番号', dmScale: '流れるコメントの大きさ', kind: '種類',
  posterNotice: '投稿の注意書き', ngWordMode: 'NG 語を含む投稿', streamQuality: '配信の画質', siteName: 'サイト名',
  terms: '利用規約', privacy: 'プライバシーポリシー',
};

/** 失敗の文言（入力の誤りは「欄の名前: 理由」を 1 行ずつ。サーバの日本語の文言があればそれ） */
export function failText(e) {
  if (e && e.details && typeof e.details === 'object' && Object.keys(e.details).length) {
    return Object.entries(e.details).map(([k, v]) => (FIELD_NAMES[k] ? `${FIELD_NAMES[k]}: ${v}` : String(v))).join('\n');
  }
  if (e && e.message && e.code !== 'INTERNAL') return e.message;
  return errorMessage(e && e.code);
}

// 画面（document）ごとの見張り: 押したボタン（runner が要求の間だけ止める）と、書きかけの欄。
//   画面の試験はモジュールを画面をまたいで使い回すので、document ごとに持つ（pwa.js の installState と同じ考え）。
//   Safari はボタンを押してもフォーカスしないので、押したボタンは click で覚える。
//   書きかけの欄: data-draft="キー" を付けた欄の input・change を覚え、描き直した後に restoreDrafts() で戻す。
//   保存できたら clearDrafts(キーの頭) で忘れる（次の描画からサーバの値を出す）。
const docStates = new WeakMap();
const draftValue = (n) => (n.type === 'checkbox' || n.type === 'radio' ? n.checked : n.value);
function docState() {
  const d = typeof document !== 'undefined' ? document : null;
  if (!d) return { drafts: new Map(), lastButton: null, lastAt: 0 };
  let st = docStates.get(d);
  if (!st) {
    const s2 = { drafts: new Map(), lastButton: null, lastAt: 0 };
    st = s2;
    docStates.set(d, s2);
    d.addEventListener('click', (e) => {
      s2.lastButton = e.target && typeof e.target.closest === 'function' ? e.target.closest('button') : null;
      s2.lastAt = Date.now();
    }, true);
    const remember = (e) => {
      const n = e.target;
      if (n && n.dataset && n.dataset.draft) s2.drafts.set(n.dataset.draft, draftValue(n));
    };
    d.addEventListener('input', remember, true);
    d.addEventListener('change', remember, true);
  }
  return st;
}
docState();

export function restoreDrafts(root = document) {
  const { drafts } = docState();
  for (const n of root.querySelectorAll('[data-draft]')) {
    const k = n.dataset.draft;
    if (!drafts.has(k)) continue;
    const v = drafts.get(k);
    if (n.type === 'checkbox' || n.type === 'radio') n.checked = !!v;
    else n.value = v;
  }
}
export function clearDrafts(...prefixes) {
  const { drafts } = docState();
  for (const k of [...drafts.keys()]) if (prefixes.some((p) => k === p || k.startsWith(p))) drafts.delete(k);
}
export const hasDrafts = (prefix = '') => [...docState().drafts.keys()].some((k) => k.startsWith(prefix));

/** 操作の結果の知らせ（node は .alert）。bad=false は成功（緑）。画面の下に重ねて出す（下の方の操作の結果も見える） */
export const messenger = toaster;

/**
 * 操作を包む: 失敗は知らせへ、成功は文言を出して読み直す。
 * @returns {(fn: () => Promise<any>, okText?: string) => Promise<any>} 失敗なら null
 */
export function runner(say, reload) {
  const st = docState(); // この画面の見張りを付ける（画面のモジュールを読み込んだときに呼ばれる）
  return async (fn, okText) => {
    // 要求の間は押したボタンを止める（続けて押して同じものが 2 つできないように）
    const b = st.lastButton && Date.now() - st.lastAt < 1500 && st.lastButton.isConnected ? st.lastButton : null;
    if (b && b.dataset.busy === '1') return null;
    if (b) { b.dataset.busy = '1'; b.disabled = true; }
    say('');
    try {
      const r = await fn();
      if (reload) await reload();
      if (okText) say(okText, false);
      return r === undefined ? true : r;
    } catch (e) {
      say(failText(e));
      return null;
    } finally {
      if (b) { delete b.dataset.busy; b.disabled = false; }
    }
  };
}

export const btn = (text, onClick, cls = 'btn ghost small', attrs = {}) => el('button', {
  class: cls, text, attrs: { type: 'button', ...attrs }, on: { click: onClick },
});

export const pill = (text, cls = '') => el('span', { class: `pill ${cls}`.trim(), text });

/** メールの一覧の上に 1 回だけ出す説明（「未確認」を全員に付けると不具合に見えるので、付けない。03 §2。2026-11-30） */
export const EMAIL_NOTE = 'メールアドレスは本人の申告です。「確認済み」は、Google・GitHub で確かめられたものです。';

/** メールアドレス（本人の申告）。外部 SSO で確かめられたもの（users.email_idp_verified）にだけ「✓ 確認済み」を付ける。03 §2 */
export function emailView(email, verified = false) {
  if (!email) return el('span', { class: 'muted', text: '—' });
  const mark = verified ? el('span', { class: 'pill visible', text: '✓ 確認済み', attrs: { title: 'Google・GitHub で確かめられたアドレス' } }) : null;
  return el('span', { class: 'email' }, [el('span', { class: 'mono', text: email }), mark]);
}

/** 入力欄（ラベル付き）。hint は下に小さく */
export function field(label, control, hint) {
  return el('label', { class: 'field' }, [el('span', { text: label }), control, hint ? el('small', { class: 'muted', text: hint }) : null]);
}

export function input(value = '', attrs = {}) {
  const node = el('input', { attrs: { type: 'text', ...attrs } });
  node.value = value == null ? '' : String(value);
  return node;
}

export function textarea(value = '', attrs = {}) {
  const node = el('textarea', { attrs: { rows: '4', ...attrs } });
  node.value = value == null ? '' : String(value);
  return node;
}

/** 選択（options: [{value, label}]）。value が無ければ先頭 */
export function select(options, value, attrs = {}) {
  const node = el('select', { attrs }, options.map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  if (value !== undefined && value !== null && options.some((o) => o.value === value)) node.value = value;
  return node;
}

export function checkbox(label, checked = false, attrs = {}) {
  const box = el('input', { attrs: { type: 'checkbox', ...attrs } });
  box.checked = !!checked;
  return { node: el('label', { class: 'check' }, [box, el('span', { text: label })]), box };
}

/** 表（headers: 見出しの配列、rows: 各行のセルの配列（文字列・Node・null））。横に長い表は枠の中で横に流す */
export function table(headers, rows, attrs = {}) {
  // 4 列以上はスマホで押しつぶさず横に送る（style.css の table.wide）
  return el('div', { class: 'table-wrap' }, [el('table', { class: headers.length >= 4 ? 'wide' : '', attrs }, [
    el('thead', {}, [el('tr', {}, headers.map((h) => el('th', { text: h })))]),
    el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((c) => el('td', {}, c == null ? [] : [c]))))),
  ])]);
}

/** 日時（年月日と時分）。無ければ — */
export function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** <input type="datetime-local"> の値（端末の時刻）⇔ ISO 8601 */
export function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function fromLocalInput(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** 写す（使えないブラウザ・http では、選んだ状態にして手で写してもらう） */
export async function copyText(text, inputNode) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* 下へ */ }
  if (inputNode && typeof inputNode.select === 'function') inputNode.select();
  return false;
}

/** 値を写せる欄（読み取り専用の入力欄＋「コピー」） */
export function copyField(value, label = 'コピー') {
  const box = input(value, { readonly: 'readonly', class: 'mono grow', 'aria-label': '値' });
  const b = btn(label, async () => {
    const ok = await copyText(value, box);
    b.textContent = ok ? 'コピーしました' : '選択しました（手で写してください）';
  });
  return el('div', { class: 'row' }, [box, b]);
}

/**
 * 1 回だけ表示する秘密（キー・リンク）。box の中身を置き換え、「閉じる」で消す（以後は二度と出せない）。
 * @param {{ title: string, items: {label: string, value: string}[], note?: string }} opts
 */
export function showOnce(box, { title, items, note }) {
  const card = el('div', { class: 'card secret', attrs: { role: 'status' } }, [
    el('strong', { text: title }),
    ...items.map((it) => el('div', { class: 'secret-item' }, [el('span', { class: 'muted', text: it.label }), copyField(it.value)])),
    el('p', { class: 'muted', text: note || 'この表示は 1 回だけです。' }),
    btn('閉じる', () => { box.replaceChildren(); }),
  ]);
  box.replaceChildren(card);
  if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
  return card;
}

/**
 * 区切りの切替（タブ）。nav にボタンを作り、sections の 1 つだけを出す。URL の #名前 で覚える（再読み込みで戻る）。
 * @param {HTMLElement} nav
 * @param {{ id: string, label: string, node: HTMLElement }[]} sections
 * @returns {{ show(id: string): void, current(): string }}
 */
export function tabs(nav, sections, { onShow } = {}) {
  let cur = null;
  const buttons = new Map();
  const show = (id) => {
    const target = sections.find((s) => s.id === id) || sections[0];
    cur = target.id;
    for (const s of sections) s.node.classList.toggle('hidden', s.id !== cur);
    for (const [sid, b] of buttons) {
      b.classList.toggle('on', sid === cur);
      b.setAttribute('aria-selected', sid === cur ? 'true' : 'false');
    }
    // スマホの横に流すタブで、選んだ区分が画面の外に残らないように（09 §3.2）
    const curBtn = buttons.get(cur);
    if (curBtn && typeof curBtn.scrollIntoView === 'function') curBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    try { history.replaceState(null, '', `#${cur}`); } catch (e) { /* 試験など */ }
    // 共通の枠（shell.js）が PC の左のメニューに区分を並べる（09 §3.2）
    const W = document.defaultView || window; // 画面の試験（jsdom）では大域の CustomEvent が画面のものと違う
    document.dispatchEvent(new W.CustomEvent('ltcs:tabs', { detail: { items: sections.map((s) => ({ id: s.id, label: s.label })), current: cur } }));
    if (onShow) onShow(cur);
  };
  // 左のメニューの区分（#名前 のリンク）・戻る/進むで区分を移る
  (document.defaultView || window).addEventListener('hashchange', () => {
    const id = (location.hash || '').slice(1);
    if (id && id !== cur && sections.some((s) => s.id === id)) show(id);
  });
  nav.replaceChildren(...sections.map((s) => {
    const b = btn(s.label, () => show(s.id), 'btn ghost small tab', { role: 'tab', 'data-tab': s.id });
    buttons.set(s.id, b);
    return b;
  }));
  nav.setAttribute('role', 'tablist');
  show((location.hash || '').slice(1));
  return { show, current: () => cur };
}

/** 状態の表示名 */
export const STATUS_LABELS = {
  tenant: { active: '有効', suspended: '停止中' },
  user: { active: '有効', disabled: '停止中' },
  member: { pending: '承認待ち', active: '参加中', rejected: '却下', banned: '参加禁止' },
  event: { draft: '下書き', published: '公開中', archived: '終了' },
  server: { active: '使用中', draining: '縮退中', disabled: '停止' },
  device: { active: '有効', disabled: '停止中' },
  program: { open: '受付中', closed: '受付終了' },
};
export const statusPill = (group, status) => pill(STATUS_LABELS[group][status] || status, ['active', 'published', 'open'].includes(status) ? 'visible' : 'off');

// ===== デバイス（テナント管理・大会管理で共通）=====
export const KIND_LABELS = { kiosk: '会場モニター（キオスク）', nanokvm: '映像の入力（NanoKVM）', overlay: 'PIP の画像の送出', lcd: '発表者モニター（IoT 液晶）' };
export const DISPLAY_MODES = [{ value: 'live', label: '会場モニター（映像＋流れるコメント）' }, { value: 'display', label: 'コメント表示（一覧＋参加 QR）' }];

const LCD_ERROR_TEXT = {
  unauthorized: 'トークンが IoT サーバと一致しません（IOT_SCREEN_TOKEN）',
  disabled: 'IoT サーバの側で、画面の受け口のトークンが設定されていません',
  not_found: 'その番号の有効なデバイスが、IoT サーバにありません',
  no_screen: 'そのデバイスに、画面を持つ機器が紐付いていません',
  network: 'IoT サーバに接続できません',
  renderer: '描画プロセスを起動できません（サーバのログを確認してください）',
  no_number: 'IoT 番号が未設定です',
};

/** 発表者モニターの状態の文言（v1 と同じ言い方）。cls: ok=送れている / warn=要対応 / idle=そのほか */
export function lcdStatusView(st) {
  if (!st) return { text: '', cls: 'idle' };
  if (st.state === 'disabled') return { text: '⚠ 無効（サーバに IOT_SCREEN_URL・IOT_SCREEN_TOKEN が未設定）', cls: 'warn' };
  if (st.state === 'unbound') return { text: '— 大会に割り当てていません（送信しません）', cls: 'idle' };
  if (st.state === 'pending') return { text: '… 確認中', cls: 'idle' };
  if (st.state === 'ok') {
    const size = st.width && st.height ? `（${st.width}×${st.height}）` : '';
    return st.online ? { text: `● 表示中${size}`, cls: 'ok' } : { text: `○ 機器がオフライン${size}（つながると表示されます）`, cls: 'idle' };
  }
  return { text: `⚠ ${LCD_ERROR_TEXT[st.code] || `送信できません（${st.code || '不明'}${st.httpStatus ? `・HTTP ${st.httpStatus}` : ''}）`}`, cls: 'warn' };
}

/** 発表者モニターの状態の文言を node に入れる（取り直したときも、同じ node を書き換えるだけ） */
export function applyLcdStatus(node, st) {
  const v = lcdStatusView(st);
  node.textContent = v.text;
  node.className = `lcd-status ${v.cls}`;
}

/** 発表者モニターの状態の表示。deviceId を渡すと data-lcd-status を付ける（lcdPoller が文言だけを取り直す） */
export function lcdStatusNode(st, deviceId) {
  const node = el('div', { attrs: deviceId ? { 'data-lcd-status': deviceId } : {} });
  applyLcdStatus(node, st);
  return node;
}

/** 発表者モニターの IoT 番号（行の補足。v1 と同じ「#16」の形） */
export const iotNumberText = (n) => (n === null || n === undefined ? 'IoT 番号 未設定' : `IoT 番号 #${n}`);

/** 発表者モニターの状態を取り直す間隔（v1 と同じ 5 秒。画面の試験は window.__lcdPollMs で短くする） */
export const LCD_POLL_MS = 5000;

/**
 * 発表者モニターの状態の文言だけを定期的に取り直す（v1 と同じ。08 §11）。行は作り直さない（開いた欄・書きかけ・「…」をそのまま）。
 * 一覧に発表者モニターがある間、画面が見えているとき（document.visibilityState）だけ 5 秒ごとにデバイスの一覧を取り、
 * data-lcd-status を付けた文言を書き換える。画面が見えるようになったときはすぐ取り直す。失敗しても何も出さない（次の回でやり直す）。
 * @param {() => Promise<{devices: object[]}>} load デバイスの一覧の API（テナント管理の台帳・大会のデバイス）
 * @returns {{ sync(devices: object[]): void, stop(): void }} 一覧を描くたびに sync を呼ぶ（発表者モニターが無くなれば止める）
 */
export function lcdPoller(load) {
  const doc = document;
  const W = doc.defaultView || window;
  const ms = Number(W.__lcdPollMs) || LCD_POLL_MS;
  let timer = null;
  let busy = false;
  const visible = () => doc.visibilityState !== 'hidden';
  const tick = async () => {
    if (busy || !visible()) return;
    busy = true;
    try {
      const { devices } = await load();
      const byId = new Map(devices.filter((d) => d.kind === 'lcd').map((d) => [d.id, d.lcd]));
      for (const node of doc.querySelectorAll('[data-lcd-status]')) {
        if (byId.has(node.dataset.lcdStatus)) applyLcdStatus(node, byId.get(node.dataset.lcdStatus));
      }
    } catch (e) {
      // 次の回でやり直す（通信の失敗・ログインの切れは、ほかの操作のときに知らせる）
    } finally {
      busy = false;
    }
  };
  const onVisible = () => { if (timer && visible()) tick(); };
  doc.addEventListener('visibilitychange', onVisible);
  return {
    sync(devices) {
      const want = devices.some((d) => d.kind === 'lcd');
      if (want && !timer) timer = setInterval(tick, ms);
      else if (!want && timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      doc.removeEventListener('visibilitychange', onVisible);
    },
  };
}

/** タグ（× で外す）。onRemove が無ければ × を出さない */
export function tag(text, onRemove, removeLabel) {
  return el('span', { class: 'tag' }, [
    el('span', { text }),
    onRemove ? el('button', { text: '×', attrs: { type: 'button', 'aria-label': removeLabel || `${text} を外す` }, on: { click: onRemove } }) : null,
  ].filter(Boolean));
}

// ===== 管理画面の並べ方の部品（09 §3.2「縦に長く探しにくい」への対処）=====
//   一覧は 1 行 1 件（rowList・rowItem）、作る欄は畳む（createBox）、長い設定は見出しで分けて（group）変えたら下の帯で保存（saveBar）。
//   見た目の決まり（09 §3.3）: 塗りのボタンは 1 つのまとまりに 1 つ。取り返しのつかない操作は「…」の中の赤い文字にして確かめる。

/**
 * 「作る」欄を押して開いたら、最初の入力欄へ移る。HTML に書いた details.create-box にも使う（createBox は自分で呼ぶ）。
 * 読み直しで開き直したとき（押していないとき）は移らない（入力中の扱いになって、ほかの画面の変更の読み直しを止めないように）。
 * @param {HTMLDetailsElement} box
 */
export function wireCreateBox(box) {
  if (!box || box.dataset.wired) return box;
  box.dataset.wired = '1';
  const summary = [...box.children].find((c) => c.tagName === 'SUMMARY');
  if (summary) {
    summary.addEventListener('click', () => {
      if (box.open) return; // 閉じる操作
      setTimeout(() => {
        if (!box.open) return;
        const first = [...box.querySelectorAll('.create-body input, .create-body select, .create-body textarea')]
          .find((n) => !n.disabled && !['hidden', 'checkbox', 'radio'].includes(n.type) && !n.closest('.hidden'));
        if (first) first.focus({ preventScroll: true });
      }, 0);
    });
  }
  return box;
}

/**
 * 畳んでおく「作る」欄（押すと開く）。中の入力は閉じても消えない。
 * @param {string} label 例「大会を作る」
 * @param {Node[]} children
 * @param {{ open?: boolean, id?: string, onToggle?: (open: boolean) => void }} [opts] onToggle は開閉を覚えるとき（読み直しても開いたまま）
 */
export function createBox(label, children, { open = false, id, onToggle } = {}) {
  const box = el('details', { class: 'create-box', attrs: id ? { id } : {} }, [
    el('summary', { class: 'btn ghost', text: `＋ ${label}` }),
    el('div', { class: 'create-body' }, children),
  ]);
  if (open) box.open = true;
  if (onToggle) box.addEventListener('toggle', () => onToggle(box.open));
  return wireCreateBox(box);
}

/** 行の並び（rowItem を入れる枠）。空なら文言 */
export function rowList(rows, emptyText = 'まだありません。', attrs = {}) {
  if (!rows.length) return el('p', { class: 'muted', text: emptyText });
  return el('div', { class: 'arows', attrs }, rows);
}

/** 一覧の見出し（「承認待ち（2）」など）。note は横に小さく添える */
export function listTitle(text, note) {
  return el('h2', { class: 'list-title' }, [el('span', { text }), note ? el('small', { class: 'muted', text: note }) : null].filter(Boolean));
}

/**
 * ふだんは畳んでおく一覧（失効したリンク・却下した人など）。見出しを押すと開く。
 * @param {string} title
 * @param {Node|Node[]} content
 * @param {{ open?: boolean, onToggle?: (open: boolean) => void }} [opts] onToggle は開閉を覚えるとき
 */
export function foldList(title, content, { open = false, onToggle } = {}) {
  const box = el('details', { class: 'list-fold' }, [el('summary', { class: 'list-title', text: title }), ...[].concat(content)]);
  if (open) box.open = true;
  if (onToggle) box.addEventListener('toggle', () => onToggle(box.open));
  return box;
}

/**
 * 一覧の 1 行: 名前・状態の札・補足と、主な操作（1 つ）。残りの操作は「…」、詳しい設定は行を開いて出す（開くのは 1 度に 1 つ）。
 * @param {{ title: string|Node, pills?: (Node|null)[], meta?: (string|Node|null)[], actions?: (Node|null)[],
 *           more?: (() => object[])|object[]|null, details?: (() => Node|Node[])|null, detailsLabel?: string,
 *           panels?: ({ key: string, label: string, build: () => Node|Node[] }|null)[], lead?: Node|null,
 *           open?: boolean|string|null, onToggle?: (open: boolean, key: string) => void, attrs?: object }} o
 *   details: 開く中身（押すと作る。閉じたら捨てる。書きかけは data-draft で戻す）。ボタンの文言は detailsLabel。
 *   panels: 開く中身が 2 つ以上のとき（例: 演目の「編集」「発表者」）。ボタンを並べ、開くのはどれか 1 つ。
 *     open にその key（true は先頭）、onToggle に key が付く。details は key 'details' の 1 つだけの形。
 *   lead: 行の頭に置くもの（並べ替えの ▲▼ など）。
 *   閉じるのは row._close()（「やめる」・保存の後など）。
 */
export function rowItem(o) {
  const titleText = typeof o.title === 'string' ? o.title : (o.title && o.title.textContent) || '';
  const actions = el('div', { class: 'arow-actions' }, (o.actions || []).filter(Boolean));
  const head = el('div', { class: 'arow-head' }, [
    o.lead || null,
    el('div', { class: 'arow-main' }, [
      el('div', { class: 'arow-title' }, [typeof o.title === 'string' ? el('strong', { text: o.title }) : o.title, ...(o.pills || [])].filter(Boolean)),
      o.meta && o.meta.some(Boolean)
        ? el('div', { class: 'arow-meta' }, o.meta.filter(Boolean).map((m) => (typeof m === 'string' ? el('span', { text: m }) : m)))
        : null,
    ].filter(Boolean)),
    actions,
  ].filter(Boolean));
  const row = el('div', { class: 'arow', attrs: o.attrs || {} }, [head]);
  const panels = (o.panels || (o.details ? [{ key: 'details', label: o.detailsLabel || '詳しく', build: o.details }] : [])).filter(Boolean);
  if (panels.length) {
    const body = el('div', { class: 'arow-body hidden' });
    const toggles = new Map();
    let cur = null; // 開いている中身の key（null は閉じている）
    const setOpen = (key, { silent = false } = {}) => {
      const prev = cur;
      if (prev === key) return;
      if (key) {
        // ほかの行を閉じる（同じ並びの中）
        const list = row.parentElement;
        if (list) for (const other of list.querySelectorAll(':scope > .arow.open')) if (other !== row && other._close) other._close();
      }
      cur = key;
      const panel = key ? panels.find((p) => p.key === key) : null;
      body.replaceChildren(...(panel ? [].concat(panel.build()).filter(Boolean) : []));
      body.classList.toggle('hidden', !panel);
      row.classList.toggle('open', !!panel);
      for (const p of panels) {
        const b = toggles.get(p.key);
        b.textContent = p.key === key ? '閉じる' : p.label;
        b.setAttribute('aria-expanded', p.key === key ? 'true' : 'false');
      }
      if (!silent && o.onToggle) {
        if (prev) o.onToggle(false, prev);
        if (key) o.onToggle(true, key);
      }
    };
    for (const p of panels) {
      const b = btn(p.label, () => setOpen(cur === p.key ? null : p.key), 'btn ghost small arow-toggle', { 'aria-expanded': 'false' });
      toggles.set(p.key, b);
      actions.appendChild(b);
    }
    row._close = () => setOpen(null);
    row.appendChild(body);
    const first = o.open === true ? panels[0].key : panels.some((p) => p.key === o.open) ? o.open : null;
    if (first) setOpen(first, { silent: true });
  }
  if (o.more) actions.appendChild(moreButton(o.more, `${titleText}の操作`));
  return row;
}

/**
 * 見出し付きのまとまり（長い設定を分ける。中に form-grid を入れると PC は 2 列）。
 * @param {string} title
 * @param {(Node|null)[]} children
 * @param {string} [note]
 */
export function group(title, children, note) {
  return el('section', { class: 'fgroup' }, [
    el('h3', { class: 'fgroup-title', text: title }),
    note ? el('p', { class: 'muted', text: note }) : null,
    ...children,
  ].filter(Boolean));
}

/**
 * 変えたら出る「変更があります［保存］［元に戻す］」の帯（画面の下に残る。09 §3.2）。
 * container の中の入力で出し、保存（onSave が false・null 以外を返したとき）・元に戻すで消す。
 * 値をプログラムで変えたとき（書きかけを戻した・ひな形を読み込んだ）は、画面が show() を呼ぶ（input・change が起きないため）。
 * @param {HTMLElement} container
 * @param {{ onSave: () => Promise<any>|any, onReset: () => void, text?: string, saveId?: string, disabled?: boolean }} o
 *   disabled: 保存を押せない状態で始める（最初の読み込みが終わるまで。読み込みが入力を上書きしたり、空の欄で保存したりしないように）。
 *   画面は saveButton.disabled = false で押せるようにする。
 */
export function saveBar(container, { onSave, onReset, text = '変更があります', saveId, disabled = false }) {
  const node = el('div', { class: 'save-bar hidden', attrs: { role: 'region', 'aria-label': '保存していない変更' } });
  const hide = () => node.classList.add('hidden');
  const show = () => node.classList.remove('hidden');
  const save = btn('保存', async () => {
    const r = await onSave();
    if (r !== false && r !== null) hide();
  }, 'btn small', saveId ? { id: saveId } : {});
  if (disabled) save.disabled = true;
  const reset = btn('元に戻す', () => {
    onReset();
    hide();
  }, 'btn ghost small');
  node.append(el('span', { text }), reset, save);
  container.addEventListener('input', show);
  container.addEventListener('change', show);
  return { node, show, hide, saveButton: save };
}

// ===== 一覧から人を選ぶダイアログ（09 §7.10。発表者・大会管理者・テナント管理者の指名）=====
const PICK_WAIT_MS = 250; // 打ち終わりを待ってからサーバに探させる
const fold = (s) => String(s || '').normalize('NFKC').toLowerCase();

/**
 * 一覧から人を選ぶダイアログ（画面に重ねる）。上の欄に打つと、その場で絞り込む（「探す」は押さない）。
 * 選んでも閉じない（続けて何人でも選べる）。閉じるのは「閉じる」・×・Esc・外側。
 * @param {{
 *   title: string, placeholder?: string, pickLabel?: string, takenLabel?: string, emptyText?: string,
 *   items?: { id: string, nickname: string, email?: string }[],
 *   load?: (q: string) => Promise<{ items: { id: string, nickname: string, email?: string }[], more: boolean }>,
 *   remote?: (q: string) => boolean,
 *   isTaken?: (item: object) => boolean,
 *   onPick: (item: object) => Promise<any>|any,
 *   opener?: () => Element|null,
 * }} o
 *   items: 全員が手元にあるとき。load: サーバから取るとき（q が空なら全員。more は「まだ続きがある」）。
 *     全員が取れたら、以後は手元で絞り込む（ニックネーム・見えているメールの一部）。取り切れないときは、打つたびに load。
 *   remote: 全員が手元にあっても、サーバに尋ねる語（伏せたメールは手元で照合できないので、メールアドレスの完全一致はサーバで）。
 *   onPick: 選んだときの処理。false・null を返したら「選ばなかった」（確認でやめた・失敗）。
 *   opener: 閉じた後に戻る場所（開いたボタンが読み直しで作り直されるため、閉じるときに探す）。
 * @returns {{ node: HTMLElement, close: () => void }}
 */
export function pickPerson(o) {
  const doc = document;
  const picked = new Set();
  let all = o.items || [];   // 語が空のときの一覧
  let complete = !!o.items;  // 全員が手元にある
  let shown = all;
  let more = false;          // いま出している一覧に続きがある
  let seq = 0;               // 遅れて返った古い応答を捨てる
  let timer = null;
  let closed = false;

  const titleId = `pick-title-${Math.random().toString(36).slice(2, 8)}`;
  const q = el('input', {
    class: 'picker-q',
    attrs: { type: 'search', placeholder: o.placeholder || '名前で絞り込む', 'aria-label': `${o.title}: 絞り込み`, autocomplete: 'off', maxlength: '254' },
  });
  const list = el('div', { class: 'picker-list', attrs: { role: 'list' } });
  const count = el('span', { class: 'muted picker-count', attrs: { 'aria-live': 'polite' } });
  const panel = el('div', { class: 'picker-panel', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId } });
  const node = el('div', { class: 'picker' });

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    doc.removeEventListener('keydown', onKey, true);
    node.remove();
    doc.body.classList.remove('picker-open');
    const back = o.opener && o.opener();
    if (back && back.isConnected) back.focus({ preventScroll: true });
  };
  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    // フォーカスはダイアログの中で回す
    const f = [...panel.querySelectorAll('input, button:not([disabled])')];
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (!panel.contains(doc.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  const taken = (it) => picked.has(it.id) || !!(o.isTaken && o.isTaken(it));
  const note = (text, cls = 'muted') => list.replaceChildren(el('p', { class: `${cls} picker-note`, text }));

  function render() {
    if (!shown.length) {
      note(q.value.trim() ? '見つかりません。' : (o.emptyText || '選べる人がいません。'));
    } else {
      list.replaceChildren(...shown.map((it) => {
        const done = taken(it);
        const row = el('button', {
          class: `picker-row${done ? ' taken' : ''}`,
          attrs: { type: 'button', role: 'listitem', 'data-pick-id': it.id, ...(done ? { disabled: '' } : {}) },
        }, [
          el('span', { class: 'picker-who' }, [
            el('strong', { text: it.nickname }),
            it.email ? el('span', { class: 'muted', text: it.email }) : null,
          ].filter(Boolean)),
          el('span', { class: 'picker-act', text: done ? (o.takenLabel || '✓ 指名済み') : (o.pickLabel || '指名') }),
        ]);
        if (!done) {
          row.addEventListener('click', async () => {
            row.disabled = true;
            let ok = false;
            try { ok = await o.onPick(it); } catch (e) { ok = false; }
            if (closed) return;
            if (ok !== false && ok !== null) picked.add(it.id);
            const top = list.scrollTop;
            render();
            list.scrollTop = top;
          });
        }
        return row;
      }));
    }
    const total = complete ? `${all.length} 人中 ` : '';
    count.textContent = shown.length
      ? `${total}${shown.length} 人${more ? '（続きがあります。名前を入れて絞り込んでください）' : ''}`
      : '';
  }

  async function fetchList(text) {
    const mine = ++seq;
    try {
      const r = await o.load(text);
      if (closed || mine !== seq) return;
      if (text === '') { all = r.items; complete = !r.more; }
      shown = r.items;
      more = !!r.more;
      render();
    } catch (e) {
      if (closed || mine !== seq) return;
      shown = [];
      more = false;
      count.textContent = '';
      note(failText(e), 'warn-text');
    }
  }

  function apply() {
    clearTimeout(timer);
    const text = q.value.trim();
    const key = fold(text);
    if (complete && !(text && o.remote && o.remote(text))) {
      seq += 1; // 待っている応答があれば捨てる
      shown = key ? all.filter((it) => fold(it.nickname).includes(key) || fold(it.email).includes(key)) : all;
      more = false;
      render();
      return;
    }
    if (!o.load) return;
    timer = setTimeout(() => fetchList(text), text ? PICK_WAIT_MS : 0);
  }

  q.addEventListener('input', apply);
  panel.append(
    el('div', { class: 'picker-head' }, [
      el('h2', { text: o.title, attrs: { id: titleId } }),
      el('button', { class: 'btn ghost small picker-x', text: '×', attrs: { type: 'button', 'aria-label': '閉じる' }, on: { click: close } }),
    ]),
    q,
    list,
    el('div', { class: 'picker-foot' }, [count, btn('閉じる', close, 'btn ghost small')]),
  );
  const back = el('div', { class: 'picker-back' });
  back.addEventListener('click', close);
  node.append(back, panel);
  doc.body.appendChild(node);
  doc.body.classList.add('picker-open');
  doc.addEventListener('keydown', onKey, true);
  if (complete) render();
  else { note('読み込んでいます…'); fetchList(''); }
  q.focus({ preventScroll: true });
  return { node, close };
}
