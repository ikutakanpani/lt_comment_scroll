// 共通モジュール：Cookie 管理 / 識別子 / API / Socket / DOM ヘルパ
// 詳細設計 6.1（本人性 Cookie 保存）/ 13（共通化方針）に対応。

// ---- Cookie ----
export function getCookie(name) {
  const escaped = name.replace(/([.$?*|{}()[\]\\/+^])/g, '\\$1');
  const m = document.cookie.match('(?:^|; )' + escaped + '=([^;]*)');
  return m ? decodeURIComponent(m[1]) : null;
}

export function setCookie(name, value) {
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
}

// ---- UUID（http の LAN アクセスで crypto.randomUUID が無い環境のフォールバック）----
export function uuid() {
  try {
    if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  } catch (e) { /* fallthrough */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ---- 識別子（authorId 公開 / authorSecret 秘密 / displayName）----
const C_ID = 'ltcs_author_id';
const C_SECRET = 'ltcs_author_secret';
const C_NAME = 'ltcs_display_name';

export function ensureIdentity() {
  let id = getCookie(C_ID);
  let secret = getCookie(C_SECRET);
  if (!id) { id = uuid(); setCookie(C_ID, id); }
  if (!secret) { secret = uuid(); setCookie(C_SECRET, secret); }
  return { authorId: id, authorSecret: secret, displayName: getCookie(C_NAME) || '' };
}

export function getDisplayName() { return getCookie(C_NAME) || ''; }
export function setDisplayName(name) { setCookie(C_NAME, name); }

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
  btn.className = className;
  btn.title = 'ダーク/ライト切替';
  const sync = () => { btn.textContent = getTheme() === 'light' ? '🌙' : '☀️'; };
  sync();
  btn.addEventListener('click', () => { toggleTheme(); sync(); });
  return btn;
}

// ---- REST API ----
export async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    // headers は opts を展開した後に確定させる（opts.headers での Content-Type 消失を防ぐ）
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || 'request failed');
    err.code = data.error && data.error.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---- Socket ----
// socket.io クライアントは /socket.io/socket.io.js（global io）から読み込む。
export function connectSocket() {
  // eslint-disable-next-line no-undef
  return io({ transports: ['websocket', 'polling'] });
}

// ---- サイト設定（サイト名・投稿者向け注意事項）----
// 公開 API /api/settings から取得し、取得失敗時は安全な既定値へフォールバックする。
let _siteSettings = null;
export async function loadSiteSettings(force = false) {
  if (_siteSettings && !force) return _siteSettings;
  try {
    const { settings } = await api('/api/settings');
    _siteSettings = settings;
  } catch (e) {
    _siteSettings = { siteTitle: 'LT Comment Scroll', posterNotice: '' };
  }
  return _siteSettings;
}

// ---- 時刻整形 ----
export function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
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

// ---- 配信画質プリセット。サーバの config.streamQualityLevels と一致させる ----
// 発表者画面が配信開始時に適用（maxWidth: 送出フレーム最大幅 / fps: 送出レート / jpegQuality: 圧縮率）。
export const STREAM_QUALITY_PRESETS = [
  { value: 'low', label: '低（軽量・回線が細い会場向け）', maxWidth: 960, fps: 1, jpegQuality: 0.6 },
  { value: 'standard', label: '標準（1280px・2fps）', maxWidth: 1280, fps: 2, jpegQuality: 0.75 },
  { value: 'high', label: '高画質（フルHD 1920px・3fps）', maxWidth: 1920, fps: 3, jpegQuality: 0.85 },
  { value: 'ultra', label: '最高（2560px・5fps・高帯域）', maxWidth: 2560, fps: 5, jpegQuality: 0.92 },
];
export function streamQualityPreset(value) {
  return STREAM_QUALITY_PRESETS.find((p) => p.value === value) || STREAM_QUALITY_PRESETS[1];
}

// ---- リアクション種別（絵文字・ラベル）。サーバの config.reactionTypes と一致させる ----
export const REACTIONS = [
  { type: 'like', emoji: '👍', label: 'いいね' },
  { type: 'smile', emoji: '😄', label: '笑顔' },
  { type: 'cry', emoji: '😢', label: '泣き' },
  { type: 'surprise', emoji: '😲', label: 'びっくり' },
  { type: 'praise', emoji: '🎉', label: '賞賛' },
];

// エラーコード → 日本語メッセージ
export const ERROR_MESSAGES = {
  RATE_LIMITED: '投稿が速すぎます。少し待ってください。',
  NG_WORD: 'NG ワードが含まれているため投稿できません。',
  ROOM_CLOSED: 'この部屋は受付を終了しています。',
  ROOM_NOT_FOUND: '部屋が見つかりません。',
  FORBIDDEN: '自分のコメントのみ操作できます。',
  INVALID_BODY: 'コメントを入力してください。',
  INVALID_NAME: '表示名を入力してください。',
  NOT_FOUND: '対象が見つかりません（削除済みの可能性）。',
  SERVER_ERROR: 'サーバーエラーが発生しました。',
  NOT_PRESENTER: '配信権限がありません（別端末が配信を引き継いだ可能性）。',
  INVALID_FRAME: '配信フレームが不正です（サイズ超過の可能性）。',
  EVENT_NOT_FOUND: 'イベントが見つかりません。',
};

export function errorMessage(code) {
  return ERROR_MESSAGES[code] || 'エラーが発生しました。';
}
