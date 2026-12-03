// 共通の枠: スマホ（900px 未満）は下のタブ、PC は左のメニュー。仕様: doc/v2/09_portal_pwa.md §3.1
//   <body data-shell> の画面でこのファイルを読み込むと差し込む。ゲスト・未ログイン・取れないときは何も出さない
//   （画面の中身はそのまま使える）。<body data-shell-task> は作業の画面（スマホではタブを隠す。上の「←」で戻る）。
//   <body data-shell-window> は別のウィンドウで使う道具の画面（会場コントロール）。PC（マウスの端末）では枠を
//   出さない（そのウィンドウから移らないように）。タッチの端末は今までどおり同じ画面で開くので、枠を出す。
//   会場コントロールの項目は、PC ではトラックごとのウィンドウで開く（2026-11-30。common.js の openToolWindow。項目の win が種類）。
//   モデレーションは今の画面で開く（2026-12-01 に一度別のウィンドウにしたが、利用者の判断で戻した）。
//   中身は GET /api/me/nav の 1 回。管理画面の区分（admin-kit の tabs）は 'ltcs:tabs' で受け取り、PC の左のメニューに並べる。
//   守りは各画面・API（ここは入口を出し分けるだけ）。
import { api, bindToolLink, getTheme, isTouchDevice, SITE_NAME, toggleTheme } from './common.js';

const WIDE = '(min-width: 900px)';
const COLLAPSED = 'ltcs_side_collapsed';
const SVG = 'http://www.w3.org/2000/svg';

// 小さな線画のアイコン（24 の枠。色は文字の色）。左のメニューの項目は、全部に付ける（2026-12-02 利用者の判断。
// 一部だけに付くと、文字の頭がそろわない）。区分（sub）には付けない
const ICONS = {
  home: 'M3 11 12 4l9 7M5 10v10h5v-6h4v6h5V10',
  event: 'M4 6h16v14H4zM4 10h16M8 3v5M16 3v5',
  present: 'M3 4h18v12H3zM12 16v4M8 20h8',
  ops: 'M4 7h10M18 7h2M4 17h4M12 17h8M14 4v6M8 14v6',
  account: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c1.5-4 4.5-6 8-6s6.5 2 8 6',
  watch: 'M3 5h18v14H3zM10 9.5v5l4.5-2.5z',
  manage: 'M6 4h12v17H6zM9 9h6M9 13h6M9 17h3',
  moderation: 'M4 5h16v11h-9l-5 4v-4H4zM9 10.5l2 2 4-4',
  control: 'M4 8h14l-3-3M20 16H6l3 3',
  tenant: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 20c.8-3.2 3-5 6-5s5.2 1.8 6 5M16 5.3a3 3 0 0 1 0 5.4M18 15.4c1.6.8 2.6 2.3 3 4.6',
  sys: 'M4 4h16v7H4zM4 13h16v7H4zM7.5 7.5h2M7.5 16.5h2',
};

const safeDecode = (s) => {
  try { return decodeURIComponent(s); } catch (e) { return s; }
};

/** いまの画面（URL から）。page: home・event・watch・present・manage・moderation・control・tenant-admin・portal・account・sys */
export function where(pathname = location.pathname) {
  const parts = pathname.split('/').filter(Boolean).map(safeDecode);
  if (parts[0] === 't' && parts[1]) {
    if (parts.length === 2) return { tenant: parts[1], page: 'home' };
    if (parts[2] === 'admin') return { tenant: parts[1], page: 'tenant-admin' };
    const out = { tenant: parts[1], event: parts[2], track: null, page: 'event' };
    if (parts[3] === 'manage') out.page = 'manage';
    else if (parts[3] === 'moderation') out.page = 'moderation';
    else if (parts[3] === 'tr' && parts[4]) {
      out.track = parts[4];
      out.page = parts[5] === 'control' ? 'control' : 'watch';
    } else if (parts[3] === 'p' && parts[4]) out.page = parts[5] === 'present' ? 'present' : 'watch';
    return out;
  }
  return { page: parts[0] || 'top' };
}

function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'sh-icon');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.appendChild(path);
  return svg;
}

function node(tag, cls, text, attrs = {}) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

/**
 * 枠の中身（左のメニューの段と、タブ）を API の応答から組み立てる。
 * @returns {{ groups: {label?: string, sub?: {text: string, href: string}, items: object[]}[], tabs: object[], ops: object[] }}
 */
export function buildModel(nav, here) {
  const groups = [];
  const ops = []; // 運営の一覧（スマホのシート・PC は大会の段に入れる）
  const t = nav.tenant;
  if (t) {
    groups.push({
      label: t.name,
      sub: nav.tenantCount > 1 ? { text: '切り替え', href: '/portal' } : null,
      items: [{ key: 'home', label: 'ホーム', href: t.url, icon: 'home', active: here.page === 'home' }],
    });
  } else {
    groups.push({ items: [{ key: 'home', label: 'ホーム', href: '/portal', icon: 'home', active: here.page === 'portal' }] });
  }
  const ev = nav.event;
  if (ev) {
    const multi = ev.tracks.length > 1;
    const items = [{ key: 'event', label: '大会ページ', href: ev.url, icon: 'event', active: here.page === 'event' }];
    for (const tr of ev.tracks) {
      if (tr.watch === false) continue; // 映像を公開しない設定で、この人は見られない（07 §17。2026-11-30）
      items.push({
        key: `watch:${tr.slug}`, label: multi ? `視聴: ${tr.name}` : '視聴', href: tr.url, icon: 'watch',
        active: here.page === 'watch' && (here.track === tr.slug || (!here.track && !multi)),
      });
    }
    const evOps = [];
    if (ev.manage) evOps.push({ key: 'manage', label: '大会の管理', href: `${ev.url}/manage`, icon: 'manage', active: here.page === 'manage', subs: here.page === 'manage' });
    if (ev.moderate) {
      evOps.push({ key: 'moderation', label: 'モデレーション', href: `${ev.url}/moderation`, icon: 'moderation', active: here.page === 'moderation' });
    }
    for (const tr of ev.tracks) {
      if (!tr.operate) continue;
      evOps.push({
        key: `control:${tr.slug}`, label: multi ? `会場コントロール: ${tr.name}` : '会場コントロール',
        href: `${tr.url}/control`, icon: 'control', active: here.page === 'control' && here.track === tr.slug, win: 'control',
      });
    }
    groups.push({ label: ev.title, items: items.concat(evOps.map((o) => ({ ...o, staff: true }))) });
    if (evOps.length) ops.push({ label: ev.title, items: evOps });
  } else if (nav.events && nav.events.length) {
    groups.push({
      label: '開催中',
      items: nav.events.map((e) => ({ key: `event:${e.slug}`, label: e.title, href: e.url, icon: 'event' })),
    });
  }
  if (!ev && nav.staffEvents && nav.staffEvents.length) {
    const items = nav.staffEvents.map((e) => ({ key: `staff:${e.slug}`, label: e.title, href: e.url, icon: 'event' }));
    groups.push({ label: '運営する大会', items });
    ops.push({ label: '運営する大会（大会のページから選ぶ）', items });
  }
  const tail = [];
  if (nav.presenting) {
    tail.push({ key: 'present', label: 'あなたの発表', href: nav.presenting.url, icon: 'present', active: here.page === 'present' });
  }
  const admin = [];
  if (t && nav.tenantAdmin) {
    admin.push({
      key: 'tenant-admin', label: 'テナント管理', href: `${t.url}/admin`, icon: 'tenant', badge: nav.pendingCount || 0,
      active: here.page === 'tenant-admin', subs: here.page === 'tenant-admin',
    });
  }
  if (nav.user && nav.user.serverAdmin) admin.push({ key: 'sys', label: 'サーバ管理', href: '/sys', icon: 'sys', active: here.page === 'sys', subs: here.page === 'sys' });
  if (admin.length) ops.push({ label: '管理', items: admin });
  tail.push(...admin);
  if (tail.length) groups.push({ items: tail });
  // アカウントは、左のメニューでは下（テーマの切り替えの上）に置く（2026-12-02 利用者の判断。スマホは下のタブの右端のまま）
  const account = { key: 'account', label: 'アカウント', href: '/account', icon: 'account', active: here.page === 'account' };

  // タブ（スマホ）
  const tabs = [{ key: 'home', label: 'ホーム', icon: 'home', href: t ? t.url : '/portal', active: ['home', 'portal'].includes(here.page) }];
  const liveOne = !ev && nav.events && nav.events.length === 1 ? nav.events[0] : null;
  if (ev || (nav.events && nav.events.length)) {
    tabs.push({
      key: 'event', label: '大会', icon: 'event',
      href: ev ? ev.url : liveOne ? liveOne.url : t ? t.url : '/portal',
      active: ['event', 'watch'].includes(here.page),
    });
  }
  if (nav.presenting) tabs.push({ key: 'present', label: '発表', icon: 'present', href: nav.presenting.url, active: here.page === 'present' });
  if (ops.length) {
    tabs.push({
      key: 'ops', label: '運営', icon: 'ops', sheet: true, badge: nav.tenantAdmin ? nav.pendingCount || 0 : 0,
      active: ['manage', 'moderation', 'control', 'tenant-admin', 'sys'].includes(here.page),
    });
  }
  tabs.push(account);
  return { groups, tabs, ops, account };
}

function itemLink(it, cls = 'sh-item') {
  const a = node('a', `${cls}${it.staff ? ' staff' : ''}${it.active ? ' on' : ''}`, null, { href: it.href });
  if (it.active) a.setAttribute('aria-current', 'page');
  if (it.icon) a.appendChild(icon(it.icon));
  a.appendChild(node('span', 'sh-label', it.label));
  if (it.badge) a.appendChild(node('span', 'sh-badge', String(it.badge), { 'aria-label': `承認待ち ${it.badge} 件` }));
  if (it.win) bindToolLink(a, it.win); // 会場コントロール: PC は別のウィンドウ（09 §3.1）
  return a;
}

function renderSide(model, state, site) {
  const side = node('aside', 'sh-side', null, { 'aria-label': 'メニュー' });
  const head = node('div', 'sh-side-head');
  head.appendChild(node('a', 'sh-site', site || SITE_NAME, { href: '/' }));
  const fold = node('button', 'sh-fold', '«', { type: 'button', title: 'メニューを畳む', 'aria-label': 'メニューを畳む' });
  fold.addEventListener('click', () => setCollapsed(true));
  head.appendChild(fold);
  side.appendChild(head);
  const navEl = node('nav', 'sh-nav', null, { 'aria-label': '画面の移動' });
  for (const g of model.groups) {
    const box = node('div', 'sh-group');
    if (g.label) {
      const lab = node('div', 'sh-group-label');
      lab.appendChild(node('span', null, g.label));
      if (g.sub) lab.appendChild(node('a', 'sh-switch', g.sub.text, { href: g.sub.href }));
      box.appendChild(lab);
    }
    for (const it of g.items) {
      box.appendChild(itemLink(it));
      if (it.subs) {
        const subs = node('div', 'sh-subs');
        state.subsBox = subs;
        box.appendChild(subs);
      }
    }
    navEl.appendChild(box);
  }
  side.appendChild(navEl);
  const foot = node('div', 'sh-side-foot');
  if (model.account) foot.appendChild(itemLink(model.account));
  const theme = node('button', 'sh-theme', null, { type: 'button' });
  const syncTheme = () => { theme.textContent = getTheme() === 'light' ? '🌙 暗い表示にする' : '☀️ 明るい表示にする'; };
  syncTheme();
  theme.addEventListener('click', () => { toggleTheme(); syncTheme(); });
  foot.appendChild(theme);
  side.appendChild(foot);
  return side;
}

function renderTabs(model, openSheet) {
  const bar = node('nav', 'sh-tabs', null, { 'aria-label': '画面の移動' });
  for (const t of model.tabs) {
    const n = t.sheet
      ? node('button', `sh-tab${t.active ? ' on' : ''}`, null, { type: 'button', 'aria-haspopup': 'dialog' })
      : node('a', `sh-tab${t.active ? ' on' : ''}`, null, { href: t.href });
    if (t.active && !t.sheet) n.setAttribute('aria-current', 'page');
    n.appendChild(icon(t.icon));
    n.appendChild(node('span', 'sh-tab-label', t.label));
    if (t.badge) n.appendChild(node('span', 'sh-badge', String(t.badge), { 'aria-label': `承認待ち ${t.badge} 件` }));
    if (t.sheet) n.addEventListener('click', openSheet);
    bar.appendChild(n);
  }
  return bar;
}

function renderSheet(model, close) {
  const wrap = node('div', 'sh-sheet hidden', null, { role: 'dialog', 'aria-modal': 'true', 'aria-label': '運営' });
  const back = node('div', 'sh-sheet-back');
  back.addEventListener('click', close);
  const panel = node('div', 'sh-sheet-panel');
  const head = node('div', 'sh-sheet-head');
  head.appendChild(node('strong', null, '運営'));
  const x = node('button', 'btn ghost small', '閉じる', { type: 'button' });
  x.addEventListener('click', close);
  head.appendChild(x);
  panel.appendChild(head);
  for (const g of model.ops) {
    panel.appendChild(node('div', 'sh-group-label', g.label));
    for (const it of g.items) panel.appendChild(itemLink(it, 'sh-item big'));
  }
  const theme = node('button', 'sh-theme', null, { type: 'button' });
  const syncTheme = () => { theme.textContent = getTheme() === 'light' ? '🌙 暗い表示にする' : '☀️ 明るい表示にする'; };
  syncTheme();
  theme.addEventListener('click', () => { toggleTheme(); syncTheme(); });
  panel.appendChild(theme);
  wrap.append(back, panel);
  return wrap;
}

function setCollapsed(on) {
  document.body.classList.toggle('sh-collapsed', on);
  try { localStorage.setItem(COLLAPSED, on ? '1' : '0'); } catch (e) { /* 保存できなくてもよい */ }
}

/** 管理画面の区分（admin-kit の tabs が知らせる）を左のメニューに並べる */
function renderSubs(box, detail) {
  if (!box || !detail || !Array.isArray(detail.items)) return;
  box.replaceChildren(...detail.items.map((s) => {
    const a = node('a', `sh-item sub${s.id === detail.current ? ' on' : ''}`, null, { href: `#${s.id}` });
    if (s.id === detail.current) a.setAttribute('aria-current', 'location');
    a.appendChild(node('span', 'sh-label', s.label));
    return a;
  }));
  document.body.classList.add('sh-has-subs');
}

/** 枠を差し込む。戻り値は試験用（組み立てた中身）。 */
export async function mountShell() {
  const body = document.body;
  if (!body || !body.hasAttribute('data-shell') || body.dataset.shellMounted) return null;
  body.dataset.shellMounted = '1';
  // 別のウィンドウの道具の画面（会場コントロール）: PC では移動の部品を出さない（09 §3.1）
  if (body.hasAttribute('data-shell-window') && !isTouchDevice()) return null;
  const here = where();
  const state = { subsBox: null, lastTabs: null };
  // 区分の知らせは枠より先に来ることがある（画面の JS が先に動く）ので、先に受けておく
  document.addEventListener('ltcs:tabs', (e) => {
    state.lastTabs = e.detail;
    renderSubs(state.subsBox, e.detail);
  });
  const q = new URLSearchParams();
  if (here.tenant) q.set('tenant', here.tenant);
  if (here.event) q.set('event', here.event);
  let nav;
  try {
    nav = await api(`/api/me/nav${q.toString() ? `?${q}` : ''}`);
  } catch (e) {
    return null; // ゲスト（401）・オフライン: 枠を出さない
  }
  const model = buildModel(nav, here);
  const sheet = renderSheet(model, () => sheet.classList.add('hidden'));
  const side = renderSide(model, state, nav.site);
  const tabsBar = renderTabs(model, () => sheet.classList.remove('hidden'));
  const open = node('button', 'sh-open', '» メニュー', { type: 'button', 'aria-label': 'メニューを開く' });
  open.addEventListener('click', () => setCollapsed(false));
  body.append(side, open, tabsBar, sheet);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') sheet.classList.add('hidden');
  });
  let collapsed = false;
  try { collapsed = localStorage.getItem(COLLAPSED) === '1'; } catch (e) { /* 既定は開く */ }
  body.classList.toggle('sh-collapsed', collapsed);
  body.classList.add('sh-on');
  if (state.lastTabs) renderSubs(state.subsBox, state.lastTabs);
  return model;
}

// 読み込まれたら差し込む（画面の試験は mountShell を直接呼ぶ）
if (typeof window !== 'undefined' && !window.__noAutoShell) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { mountShell(); });
  else mountShell();
}

export const SHELL_WIDE_QUERY = WIDE;
