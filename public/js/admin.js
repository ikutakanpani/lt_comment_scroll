// 管理画面ロジック（イベント作成 + イベント配下の部屋/モデレーション/NG 管理）
import { api, el, fmtTime, applyTheme, makeThemeToggle, STREAM_QUALITY_PRESETS } from './common.js';

const PASS_KEY = 'ltcs.admin.pass';
const getPass = () => sessionStorage.getItem(PASS_KEY) || '';
const setPass = (p) => sessionStorage.setItem(PASS_KEY, p);
const clearPass = () => sessionStorage.removeItem(PASS_KEY);

// 管理 API（パスコードヘッダ付与）
function adminApi(path, opts = {}) {
  return api(path, { ...opts, headers: { 'X-Admin-Passcode': getPass(), ...(opts.headers || {}) } });
}
// 401 のときログイン画面へ戻す共通ハンドラ
function guarded(fn) {
  return fn().catch((e) => {
    if (e.status === 401) { clearPass(); showLogin(); }
    else alert('エラー: ' + (e.message || e.code || '不明'));
  });
}

const state = { current: null }; // 選択中イベント {slug, title}

const loginView = document.getElementById('admin-login');
const dashView = document.getElementById('admin-dash');
const detail = document.getElementById('event-detail');

function showLogin() {
  loginView.classList.remove('hidden');
  dashView.classList.add('hidden');
  const input = document.getElementById('pass-input');
  input.value = '';
  input.focus();
}
function showDash() {
  loginView.classList.add('hidden');
  dashView.classList.remove('hidden');
  refreshEvents();
  loadSiteSettings();
}

// ===== サイト設定（ページ名称・投稿者注意事項）=====
async function loadSiteSettings() {
  await guarded(async () => {
    const { settings } = await adminApi('/api/admin/settings');
    document.getElementById('set-site-title').value = settings.siteTitle || '';
    document.getElementById('set-notice').value = settings.posterNotice || '';
    document.getElementById('set-quality').value = settings.streamQuality || 'standard';
  });
}
function saveSiteSettings() {
  const siteTitle = document.getElementById('set-site-title').value.trim();
  const posterNotice = document.getElementById('set-notice').value;
  const streamQuality = document.getElementById('set-quality').value;
  if (!siteTitle) { alert('ページ名称を入力してください。'); return; }
  guarded(async () => {
    await adminApi('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ siteTitle, posterNotice, streamQuality }) });
    alert('サイト設定を保存しました。');
  });
}

// ===== ログイン =====
async function doLogin(passcode) {
  if (!passcode) return;
  setPass(passcode);
  try {
    await adminApi('/api/admin/login', { method: 'POST', body: '{}' });
    showDash();
  } catch (e) {
    clearPass();
    alert('パスコードが違います。');
  }
}

// ===== イベント =====
async function refreshEvents() {
  await guarded(async () => {
    const { events } = await adminApi('/api/admin/events');
    const tbody = document.getElementById('events-tbody');
    tbody.replaceChildren(...events.map(eventRow));
    if (!events.length) tbody.appendChild(el('tr', {}, el('td', { attrs: { colspan: '4' }, text: 'まだ大会がありません。上のフォームから作成してください。' })));
  });
}

function eventRow(ev) {
  const url = `${location.origin}/${ev.slug}/`;
  const titleCell = el('td', {}, [
    el('div', { text: ev.title, attrs: { style: 'font-weight:700' } }),
    el('div', { class: 'muted', text: fmtTime(ev.createdAt) + ' 作成' }),
  ]);
  const roomCell = el('td', { text: String(ev.roomCount ?? 0) });
  const urlCell = el('td', {}, el('div', { class: 'linkish', text: url, on: { click: () => copy(url) } }));
  const actions = el('td', {}, [
    el('button', { class: 'btn small', text: '管理する', on: { click: () => openEvent(ev) } }),
    el('button', { class: 'btn ghost small', text: '改名', on: { click: () => renameEvent(ev) } }),
    el('button', { class: 'btn danger small', text: '削除', on: { click: () => deleteEvent(ev) } }),
  ]);
  actions.style.display = 'flex';
  actions.style.flexDirection = 'column';
  actions.style.gap = '6px';
  return el('tr', {}, [titleCell, roomCell, urlCell, actions]);
}

function createEvent() {
  const input = document.getElementById('new-event-title');
  if (!input.value.trim()) { input.focus(); return; }
  guarded(async () => {
    const { event } = await adminApi('/api/admin/events', { method: 'POST', body: JSON.stringify({ title: input.value.trim() }) });
    input.value = '';
    await refreshEvents();
    openEvent(event);
  });
}

function renameEvent(ev) {
  const title = window.prompt('大会名', ev.title);
  if (title == null || !title.trim()) return;
  guarded(async () => {
    await adminApi(`/api/admin/events/${ev.slug}`, { method: 'PATCH', body: JSON.stringify({ title: title.trim() }) });
    if (state.current && state.current.slug === ev.slug) state.current.title = title.trim();
    refreshEvents();
    if (state.current && state.current.slug === ev.slug) renderDetailHeader();
  });
}

function deleteEvent(ev) {
  if (!window.confirm(`大会「${ev.title}」を削除しますか？\n配下の部屋・コメントもすべて削除されます。`)) return;
  guarded(async () => {
    await adminApi(`/api/admin/events/${ev.slug}`, { method: 'DELETE' });
    if (state.current && state.current.slug === ev.slug) closeEvent();
    refreshEvents();
  });
}

// ===== イベント詳細（部屋管理など）=====
function openEvent(ev) {
  state.current = { slug: ev.slug, title: ev.title, controlKey: ev.controlKey || '' };
  detail.classList.remove('hidden');
  renderDetailHeader();
  refreshRooms();
  refreshNgWords();
  document.getElementById('mod-list').replaceChildren();
  detail.scrollIntoView({ behavior: 'smooth' });
}
function closeEvent() {
  state.current = null;
  detail.classList.add('hidden');
}
function renderDetailHeader() {
  document.getElementById('ed-title').textContent = `「${state.current.title}」の管理`;
  const base = `${location.origin}/${state.current.slug}`;
  const bindUrl = (id, url, label = '') => {
    const node = document.getElementById(id);
    node.textContent = url + label;
    node.onclick = () => copy(url); // コピーは URL のみ（ラベルは含めない）
  };
  bindUrl('ed-part-url', `${base}/`);
  // コントロール URL はキー入り（会場オペレーターにのみ共有すること）
  bindUrl('ed-control-url', `${base}/control?key=${encodeURIComponent(state.current.controlKey)}`);
  bindUrl('ed-stage-display-url', `${base}/stage/display`, ' (会場モニター)');
  bindUrl('ed-stage-live-url', `${base}/stage/live`, ' (オンライン視聴)');
}

// ===== 部屋 =====
async function refreshRooms() {
  if (!state.current) return;
  await guarded(async () => {
    const { rooms } = await adminApi(`/api/admin/events/${state.current.slug}/rooms`);
    const tbody = document.getElementById('rooms-tbody');
    tbody.replaceChildren(...rooms.map(roomRow));
    if (!rooms.length) tbody.appendChild(el('tr', {}, el('td', { attrs: { colspan: '5' }, text: 'まだ部屋がありません。' })));
    const modSelect = document.getElementById('mod-room');
    modSelect.replaceChildren(...rooms.map((r) => el('option', { text: r.title, attrs: { value: r.id } })));
  });
}

function roomRow(room) {
  const base = `${location.origin}/${state.current.slug}`;
  const partUrl = `${base}/room/${room.id}`;
  const monUrl = `${base}/display/${room.id}`;
  const liveUrl = `${base}/live/${room.id}`;
  // 発表者 URL は配信キー入り（発表者本人にのみ共有すること）
  const presUrl = `${base}/present/${room.id}?key=${encodeURIComponent(room.presenterKey || '')}`;

  const titleCell = el('td', {}, [
    el('div', { text: room.title, attrs: { style: 'font-weight:700' } }),
    room.description ? el('div', { class: 'muted', text: room.description }) : null,
  ]);
  const statusCell = el('td', {}, el('span', {
    class: `pill ${room.status === 'open' ? 'visible' : 'hidden'}`,
    text: room.status === 'open' ? '受付中' : '終了',
  }));
  const countCell = el('td', { text: String(room.commentCount ?? 0) });
  const linkCell = el('td', {}, [
    el('div', { class: 'linkish', text: partUrl, on: { click: () => copy(partUrl) } }),
    el('div', { class: 'linkish', text: monUrl + ' (モニター)', on: { click: () => copy(monUrl) } }),
    el('div', { class: 'linkish', text: liveUrl + ' (ライブ視聴)', on: { click: () => copy(liveUrl) } }),
    el('div', { class: 'linkish', text: presUrl + ' (発表者・秘匿)', on: { click: () => copy(presUrl) } }),
  ]);
  const toggleLabel = room.status === 'open' ? '受付終了' : '再開';
  const actionCell = el('td', {}, [
    el('button', { class: 'btn ghost small', text: '題名編集', on: { click: () => editRoom(room) } }),
    el('button', { class: 'btn ghost small', text: toggleLabel, on: { click: () => toggleRoom(room) } }),
    el('button', { class: 'btn danger small', text: '削除', on: { click: () => deleteRoom(room) } }),
  ]);
  actionCell.style.display = 'flex';
  actionCell.style.flexDirection = 'column';
  actionCell.style.gap = '6px';
  return el('tr', {}, [titleCell, statusCell, countCell, linkCell, actionCell]);
}

function createRoom() {
  const title = document.getElementById('new-title');
  const desc = document.getElementById('new-desc');
  if (!title.value.trim()) { title.focus(); return; }
  guarded(async () => {
    await adminApi(`/api/admin/events/${state.current.slug}/rooms`, {
      method: 'POST',
      body: JSON.stringify({ title: title.value.trim(), description: desc.value.trim() }),
    });
    title.value = ''; desc.value = '';
    refreshRooms();
  });
}
function editRoom(room) {
  const title = window.prompt('題名', room.title);
  if (title == null || !title.trim()) return;
  const description = window.prompt('説明（空でも可）', room.description) ?? room.description;
  guarded(async () => {
    await adminApi(`/api/admin/events/${state.current.slug}/rooms/${room.id}`, { method: 'PATCH', body: JSON.stringify({ title: title.trim(), description }) });
    refreshRooms();
  });
}
function toggleRoom(room) {
  const status = room.status === 'open' ? 'closed' : 'open';
  guarded(async () => {
    await adminApi(`/api/admin/events/${state.current.slug}/rooms/${room.id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    refreshRooms();
  });
}
function deleteRoom(room) {
  if (!window.confirm(`部屋「${room.title}」を削除しますか？コメントもすべて削除されます。`)) return;
  guarded(async () => {
    await adminApi(`/api/admin/events/${state.current.slug}/rooms/${room.id}`, { method: 'DELETE' });
    refreshRooms();
    document.getElementById('mod-list').replaceChildren();
  });
}

// ===== モデレーション =====
function loadModeration() {
  const roomId = document.getElementById('mod-room').value;
  const box = document.getElementById('mod-list');
  if (!roomId) { box.replaceChildren(el('p', { class: 'muted', text: '部屋を選んでください。' })); return; }
  box.replaceChildren(el('p', { class: 'muted', text: '読み込み中…' }));
  guarded(async () => {
    const { comments } = await adminApi(`/api/admin/events/${state.current.slug}/rooms/${roomId}/comments`);
    if (!comments.length) { box.replaceChildren(el('p', { class: 'muted', text: 'コメントがありません。' })); return; }
    box.replaceChildren(...comments.map(modRow));
  });
}
function modRow(c) {
  const head = el('div', { class: 'row', attrs: { style: 'gap:8px;margin-bottom:4px;' } }, [
    el('span', { attrs: { style: 'font-weight:700' }, text: c.displayName }),
    el('span', { class: 'muted', text: fmtTime(c.createdAt) }),
    el('span', { class: `pill ${c.status}`, text: c.status === 'visible' ? '表示中' : '非表示' }),
    c.edited ? el('span', { class: 'muted', text: '編集済み' }) : null,
  ]);
  const body = el('div', { text: c.body, attrs: { style: 'margin-bottom:6px;white-space:pre-wrap;word-break:break-word;' } });
  const actions = el('div', { class: 'row' }, [
    c.status === 'visible' ? el('button', { class: 'btn ghost small', text: '非表示', on: { click: () => hideComment(c.id) } }) : null,
    el('button', { class: 'btn danger small', text: '削除', on: { click: () => deleteComment(c.id) } }),
  ]);
  return el('div', { class: 'card', attrs: { style: 'margin-bottom:10px;' } }, [head, body, actions]);
}
function hideComment(id) {
  guarded(async () => { await adminApi(`/api/admin/comments/${id}/hide`, { method: 'POST', body: '{}' }); loadModeration(); });
}
function deleteComment(id) {
  if (!window.confirm('このコメントを削除しますか？')) return;
  guarded(async () => { await adminApi(`/api/admin/comments/${id}/delete`, { method: 'POST', body: '{}' }); loadModeration(); });
}

// ===== NG ワード =====
function refreshNgWords() {
  if (!state.current) return;
  guarded(async () => {
    const { words } = await adminApi(`/api/admin/events/${state.current.slug}/ng-words`);
    renderNgWords(words);
  });
}
function renderNgWords(words) {
  const box = document.getElementById('ng-list');
  if (!words.length) { box.replaceChildren(el('span', { class: 'muted', text: 'NG ワードは未登録です。' })); return; }
  box.replaceChildren(...words.map((w) => el('span', { class: 'tag' }, [w, el('button', { text: '×', on: { click: () => removeNgWord(w) } })])));
}
function addNgWord() {
  const input = document.getElementById('ng-input');
  if (!input.value.trim()) return;
  guarded(async () => {
    const { words } = await adminApi(`/api/admin/events/${state.current.slug}/ng-words`, { method: 'POST', body: JSON.stringify({ word: input.value.trim() }) });
    input.value = '';
    renderNgWords(words);
  });
}
function removeNgWord(word) {
  guarded(async () => {
    const { words } = await adminApi(`/api/admin/events/${state.current.slug}/ng-words/${encodeURIComponent(word)}`, { method: 'DELETE' });
    renderNgWords(words);
  });
}

// ===== ユーティリティ =====
async function copy(text) {
  try { await navigator.clipboard.writeText(text); alert('コピーしました:\n' + text); }
  catch (e) { window.prompt('コピーしてください', text); }
}

// ===== 起動 =====
function main() {
  applyTheme();
  document.getElementById('theme-slot').appendChild(makeThemeToggle());
  document.getElementById('set-quality').replaceChildren(
    ...STREAM_QUALITY_PRESETS.map((p) => el('option', { text: p.label, attrs: { value: p.value } })),
  );

  document.getElementById('pass-submit').addEventListener('click', () => doLogin(document.getElementById('pass-input').value.trim()));
  document.getElementById('pass-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(e.target.value.trim()); });
  document.getElementById('logout').addEventListener('click', () => { clearPass(); showLogin(); });
  document.getElementById('new-event').addEventListener('click', createEvent);
  document.getElementById('new-event-title').addEventListener('keydown', (e) => { if (e.key === 'Enter') createEvent(); });
  document.getElementById('ed-close').addEventListener('click', closeEvent);
  document.getElementById('new-room').addEventListener('click', createRoom);
  document.getElementById('mod-load').addEventListener('click', loadModeration);
  document.getElementById('ng-add').addEventListener('click', addNgWord);
  document.getElementById('ng-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addNgWord(); });
  document.getElementById('set-save').addEventListener('click', saveSiteSettings);

  if (getPass()) showDash();
  else showLogin();
}

main();
