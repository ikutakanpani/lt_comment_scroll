// テナント管理（/t/{tenant}/admin。テナント管理者）。仕様: doc/v2/09_portal_pwa.md §2.12・§3.2・§3.3、06 §2.4、03 §5〜§7・§11、08 §2〜§6
//   大会（作成・公開・終了・削除・大会管理者）、メンバー（承認待ち・ロール・参加禁止・除名・回復リンク）、招待リンク、
//   ゲスト参加リンク、デバイス（台帳・キー・括り付け・割当）、設定（注意書き・NG 語の方式・画質・既定の中継サーバ・共通の NG 語）。
//   並べ方（09 §3.2）: 一覧は 1 行 1 件。主な操作だけを行に出し、ほかは「…」（取り返しのつかないものは赤い文字で、確かめる）。
//   大会管理者の指名・デバイスの割当と設定は行を開いて出す（開くのは 1 度に 1 つ。読み直しても開いたまま）。
//   作る欄は「＋」で開く。設定は見出しで分け、変えたら下の帯で保存する（最初の読み込みが終わるまでは保存を押せない）。
//   キー・回復リンクは表示が 1 回だけ（showOnce）。招待・ゲストのリンクはあとからも写せる（サーバが戻せる形で持つ）。
//   v1 から戻したもの（2026-12-01）: 大会の行の演目の数、発表者モニターの IoT 番号（#16）と、状態の文言の取り直し（画面が見えている間
//   5 秒ごと。行は作り直さない＝開いた欄・書きかけはそのまま。admin-kit の lcdPoller）。
import { api, applyTheme, BADGE_LABELS, el, fmtPeriod, isEnterKey, navigate, STREAM_QUALITY_PRESETS } from './common.js';
import {
  btn, clearDrafts, copyField, copyText, DISPLAY_MODES, EMAIL_NOTE, emailView, failText, field, fmtDateTime, foldList, fromLocalInput, group, hasDrafts, input,
  iotNumberText, KIND_LABELS, lcdPoller, lcdStatusNode, listTitle, messenger, pickPerson, pill, restoreDrafts, rowItem, rowList, runner, saveBar, select,
  showOnce, statusPill, STATUS_LABELS, tabs, tag, wireCreateBox,
} from './admin-kit.js';

// コメントの印の種類（発表者・運営・ゲスト。09 §7.13）
const BADGE_KINDS = Object.keys(BADGE_LABELS);
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const slug = (location.pathname.split('/')[2] || '');
const T = (path = '') => `/api/t/${enc(decodeURIComponent(slug))}${path}`;
const A = (path = '') => T(`/admin${path}`);
const say = messenger($('ta-msg'));
const state = {
  me: null, tenant: null, events: [], members: [], invites: [], guestLinks: [], devices: [], settings: null, ngWords: [],
  eventDetails: new Map(), // 割当の選択肢（大会 → トラック・演目）
  open: null, // 開いている行（'event:ID'・'device:ID'）。読み直しても開いたまま
  folds: new Set(), // 開いている畳んだ一覧（失効したリンク・却下と参加禁止）
  fresh: null, // 作ったばかりの行の ID（少しの間だけ色を付ける）
};
let settingsBar = null; // 設定の「変更があります［保存］［元に戻す］」
let lcd = null; // 発表者モニターの状態の取り直し（5 秒ごと。文言だけを書き換える。admin-kit の lcdPoller）

const LINK_STATUS = { active: '有効', revoked: '失効', expired: '期限切れ', exhausted: '回数切れ' };
const ROLE_LABELS = { tenant_admin: 'テナント管理者', event_admin: '大会管理者', presenter: '発表者' };

async function loadAll() {
  const [info, ev, mem, inv, gl, dv, st, ng] = await Promise.all([
    api(T()), api(A('/events')), api(A('/members')), api(A('/invites')), api(A('/guest-links')), api(A('/devices')),
    api(A('/settings')), api(A('/ng-words')),
  ]);
  state.tenant = info.tenant;
  state.events = ev.events;
  state.members = mem.members;
  state.invites = inv.invites;
  state.guestLinks = gl.guestLinks;
  state.devices = dv.devices;
  state.settings = st;
  state.ngWords = ng.ngWords;
  state.eventDetails.clear();
  render();
}
const run = runner(say, loadAll);
const call = runner(say, null);

function render() {
  $('ta-title').textContent = `テナント管理 — ${state.tenant.name}`;
  document.title = `テナント管理 — ${state.tenant.name}`;
  renderEvents();
  renderMembers();
  renderInvites();
  renderGuests();
  renderDevices();
  renderSettings();
  // 作ったばかりの行を見えるところへ（色は少しの間だけ）
  const fresh = document.querySelector('.arow.fresh');
  state.fresh = null;
  if (fresh && typeof fresh.scrollIntoView === 'function') fresh.scrollIntoView({ block: 'nearest' });
}

const eventOptions = (filter = () => true) => state.events.filter(filter).map((e) => ({ value: e.id, label: `${e.title}（${STATUS_LABELS.event[e.status]}）` }));
const activeMembers = () => state.members.filter((m) => m.status === 'active');
const isMe = (m) => state.me && m.userId === state.me.user.id;

/** 行を開いたかを覚える（読み直しても開いたまま。開くのは 1 度に 1 つ） */
const remember = (key) => ({
  open: state.open === key,
  onToggle: (open) => {
    if (open) state.open = key;
    else if (state.open === key) state.open = null;
  },
});
/** 作ったばかりの行に印を付ける */
const mark = (row, id) => {
  if (id && state.fresh === id) row.classList.add('fresh');
  return row;
};
/** 畳んだ一覧（開いたかを覚える） */
const fold = (key, title, content) => foldList(title, content, {
  open: state.folds.has(key),
  onToggle: (open) => (open ? state.folds.add(key) : state.folds.delete(key)),
});

// ===== 大会 =====
function renderEvents() {
  $('ta-events').replaceChildren(rowList(state.events.map(eventRow), '大会はまだありません。「＋ 大会を作る」から作れます。'));
}

function eventRow(e) {
  const base = `/t/${slug}/${enc(e.slug)}`;
  const setStatus = (status, text) => run(() => api(A(`/events/${e.id}`), { method: 'PATCH', body: { status } }), text);
  const admins = state.members.filter((m) => m.roles.some((r) => r.role === 'event_admin' && r.eventId === e.id));
  // 公開・終了・下書きに戻す・削除は「…」の中（09 §3.2）
  const more = [];
  if (e.status === 'draft') more.push({ label: '公開', onClick: () => setStatus('published', '公開しました（メンバーが見られます）。') });
  if (e.status === 'published') {
    more.push({
      label: '終了',
      onClick: () => {
        if (!confirm(`「${e.title}」を終了しますか？ コメントは見られますが、投稿・配信はできなくなります。`)) return;
        setStatus('archived', '終了しました。');
      },
    });
  }
  if (e.status === 'archived') more.push({ label: '公開に戻す', onClick: () => setStatus('published', '公開に戻しました。') });
  if (e.status !== 'draft') {
    more.push({
      label: '下書きに戻す',
      onClick: () => {
        if (!confirm(`「${e.title}」を下書きに戻しますか？ 管理者以外は見られなくなります。`)) return;
        setStatus('draft', '下書きに戻しました。');
      },
    });
  }
  more.push({ label: '大会ページを開く', onClick: () => navigate(base) });
  // URL の名前は行に出さず、ここから URL ごと写せるようにする（2026-12-02）
  more.push({
    label: '大会ページの URL をコピー',
    onClick: async () => {
      const url = new URL(base, location.href).href;
      if (await copyText(url)) say('大会ページの URL をコピーしました。', false);
      else prompt('大会ページの URL です。コピーしてください。', url);
    },
  });
  more.push({
    label: '削除',
    danger: true,
    onClick: () => {
      const typed = prompt(`大会「${e.title}」を削除します。トラック・演目・コメントも消え、元に戻せません。確かめるため、大会の URL の名前（${e.slug}）を入力してください。`);
      if (typed === null) return;
      if (typed.trim() !== e.slug) { say('入力が大会の URL の名前と一致しません。'); return; }
      run(() => api(A(`/events/${e.id}`), { method: 'DELETE' }), `「${e.title}」を削除しました。`);
    },
  });
  return mark(rowItem({
    title: e.title,
    pills: [statusPill('event', e.status)],
    meta: [
      fmtPeriod(e.startsAt, e.endsAt) || '日時は未設定',
      `演目 ${e.programCount ?? 0}`, // v1 の大会の一覧の「部屋数」
      `大会管理者: ${admins.map((m) => m.nickname).join('、') || 'なし'}`,
    ],
    actions: [el('a', { class: 'btn ghost small go', text: '大会の管理', attrs: { href: `${base}/manage` } })],
    details: () => eventAdminsPanel(e, admins),
    detailsLabel: '大会管理者',
    ...remember(`event:${e.id}`),
    more,
    attrs: { 'data-event': e.slug },
  }), e.id);
}

/** 大会管理者の指名（行を開いて出す） */
function eventAdminsPanel(e, admins) {
  // メンバーの一覧から選ぶ（重ねて出すダイアログ。09 §7.10）。メンバーは手元にあるので、絞り込みは手元で
  const pick = btn('＋ 大会管理者を選ぶ', () => pickPerson({
    title: `大会管理者を選ぶ — ${e.title}`,
    placeholder: '名前・メールアドレスで絞り込む',
    emptyText: '参加中のメンバーがいません。',
    items: activeMembers().map((m) => ({ id: m.userId, nickname: m.nickname, email: m.email || '' })),
    isTaken: (m) => admins.some((a) => a.userId === m.id),
    onPick: (m) => run(() => api(A('/roles'), { method: 'POST', body: { userId: m.id, role: 'event_admin', eventId: e.id } }), `${m.nickname} を大会管理者に指名しました。`),
    opener: () => document.querySelector(`[data-event="${e.slug}"] [data-pick]`),
  }), 'btn ghost small', { 'data-pick': '', 'aria-haspopup': 'dialog' });
  return group('大会管理者', [
    el('div', { class: 'tags' }, admins.length
      ? admins.map((m) => roleTag(m, { role: 'event_admin', eventId: e.id }))
      : [el('span', { class: 'muted', text: 'いません（テナント管理者は全部の大会を扱えます）。' })]),
    el('div', { class: 'row' }, [pick]),
  ], 'この大会の情報・トラック・演目・発表者を扱えます。');
}

function roleTag(m, role) {
  return tag(m.nickname, () => {
    if (!confirm(`${m.nickname} を${ROLE_LABELS[role.role]}から外しますか？`)) return;
    run(() => api(A('/roles'), { method: 'DELETE', body: { userId: m.userId, ...role } }), '外しました。');
  }, `${m.nickname} を${ROLE_LABELS[role.role]}から外す`);
}

async function createEvent() {
  const body = {
    title: $('ta-ev-title').value.trim(),
    ...($('ta-ev-slug').value.trim() ? { slug: $('ta-ev-slug').value.trim() } : {}),
    startsAt: fromLocalInput($('ta-ev-starts').value),
    endsAt: fromLocalInput($('ta-ev-ends').value),
  };
  const r = await run(async () => {
    const res = await api(A('/events'), { method: 'POST', body });
    state.fresh = res.event && res.event.id;
    return res;
  }, `大会「${body.title}」を作りました（下書き）。`);
  if (r) {
    for (const id of ['ta-ev-title', 'ta-ev-slug', 'ta-ev-starts', 'ta-ev-ends']) $(id).value = '';
    $('ta-ev-new').open = false;
  }
}

// ===== メンバー =====
/** ロールの札（テナント管理者・大会管理者（大会名）・発表者（演目の数）） */
function rolePills(m) {
  const out = [];
  for (const r of m.roles) {
    if (r.role === 'tenant_admin') out.push(pill('テナント管理者', 'role'));
    else if (r.role === 'event_admin') out.push(pill(`大会管理者（${(state.events.find((e) => e.id === r.eventId) || {}).title || '—'}）`, 'role'));
  }
  const presenting = m.roles.filter((r) => r.role === 'presenter').length;
  if (presenting) out.push(pill(`発表者（${presenting} 演目）`));
  return out;
}

const decide = (m, action, text) => run(() => api(A(`/members/${m.userId}`), { method: 'PATCH', body: { action } }), text);
const banItem = (m, text) => ({
  label: '参加禁止',
  danger: true,
  onClick: () => {
    if (!confirm(text)) return;
    decide(m, 'ban', `${m.nickname} を参加禁止にしました。`);
  },
});

function renderMembers() {
  const pending = state.members.filter((m) => m.status === 'pending');
  const active = activeMembers();
  const blocked = state.members.filter((m) => m.status === 'rejected' || m.status === 'banned');
  // 承認待ちを先頭に（承認・却下はすぐ押せる）。いなければ出さない
  $('ta-pending').replaceChildren(...(pending.length ? [listTitle(`承認待ち（${pending.length}）`), rowList(pending.map(pendingRow))] : []));
  $('ta-members').replaceChildren(listTitle(`メンバー（${active.length}）`), rowList(active.map(memberRow), 'メンバーはいません。'));
  $('ta-blocked').replaceChildren(...(blocked.length ? [fold('blocked', `却下・参加禁止（${blocked.length}）`, rowList(blocked.map(blockedRow)))] : []));
}

function pendingRow(m) {
  return rowItem({
    title: m.nickname,
    meta: [emailView(m.email, m.emailIdpVerified), m.inviteLabel ? `招待リンク「${m.inviteLabel}」` : null,
      m.guestLinkLabel !== null && m.guestLinkLabel !== undefined ? `ゲスト参加リンク「${m.guestLinkLabel || '名前なし'}」` : null, `申請 ${fmtDateTime(m.requestedAt)}`],
    actions: [
      btn('承認', () => decide(m, 'approve', `${m.nickname} を承認しました。`), 'btn ghost small go'),
      btn('却下', () => decide(m, 'reject', `${m.nickname} を却下しました。`)),
    ],
    more: [banItem(m, `${m.nickname} を参加禁止にしますか？ この招待リンクからも申請できなくなります。`)],
    attrs: { 'data-member': m.userId },
  });
}

function memberRow(m) {
  // 自分の行には操作を出さない（サーバも断る。脱退はアカウント設定から）
  const me = isMe(m);
  return rowItem({
    title: me ? `${m.nickname}（あなた）` : m.nickname,
    pills: rolePills(m),
    meta: [emailView(m.email, m.emailIdpVerified), me ? '自分の所属・ロールはここでは変えられません' : null],
    more: me ? null : () => memberMenu(m),
    attrs: { 'data-member': m.userId },
  });
}

/** メンバーの「…」: ロール・回復リンク・参加禁止・除名 */
function memberMenu(m) {
  const admin = m.roles.some((r) => r.role === 'tenant_admin');
  return [
    admin
      ? {
        label: 'テナント管理者から外す',
        onClick: () => {
          if (!confirm(`${m.nickname} をテナント管理者から外しますか？`)) return;
          run(() => api(A('/roles'), { method: 'DELETE', body: { userId: m.userId, role: 'tenant_admin' } }), '外しました。');
        },
      }
      : {
        label: 'テナント管理者にする',
        onClick: () => {
          if (!confirm(`${m.nickname} をテナント管理者にしますか？ このテナントのすべてを扱えるようになります。`)) return;
          run(() => api(A('/roles'), { method: 'POST', body: { userId: m.userId, role: 'tenant_admin' } }), 'テナント管理者にしました。');
        },
      },
    // 回復リンクはテナント管理者には出せない（サーバ管理者が出す。03 §12.2。押すと断られるので出さない）
    admin ? null : { label: '回復リンクを発行', onClick: () => issueRecovery(m) },
    banItem(m, `${m.nickname} を参加禁止にしますか？ このテナントの画面を使えなくなります。`),
    {
      label: '除名',
      danger: true,
      onClick: () => {
        if (!confirm(`${m.nickname} を除名しますか？ ロールも外れます（招待リンクから申請し直せます）。`)) return;
        run(() => api(A(`/members/${m.userId}`), { method: 'DELETE' }), `${m.nickname} を除名しました。`);
      },
    },
  ];
}

async function issueRecovery(m) {
  if (!confirm(`${m.nickname} の回復リンクを発行しますか？`)) return;
  const r = await call(() => api(A(`/members/${m.userId}/recovery-link`), { method: 'POST' }));
  if (r) {
    showOnce($('ta-secret'), {
      title: `${m.nickname} の回復リンク（有効期限 ${fmtDateTime(r.expiresAt)}）`, items: [{ label: '回復リンク', value: r.url }],
      note: 'この表示は 1 回だけです。本人と確かめられる手段で渡してください。',
    });
  }
}

function blockedRow(m) {
  const banned = m.status === 'banned';
  return rowItem({
    title: m.nickname,
    pills: [pill(STATUS_LABELS.member[m.status], 'off')],
    meta: [emailView(m.email, m.emailIdpVerified), m.decidedAt ? `${STATUS_LABELS.member[m.status]} ${fmtDateTime(m.decidedAt)}` : null],
    actions: [banned
      ? btn('参加禁止を解く', () => decide(m, 'unban', '参加禁止を解きました。'))
      : btn('承認', () => decide(m, 'approve', `${m.nickname} を承認しました。`), 'btn ghost small go')],
    more: banned ? null : [banItem(m, `${m.nickname} を参加禁止にしますか？ 招待リンクからも申請できなくなります。`)],
    attrs: { 'data-member': m.userId },
  });
}

// ===== 招待リンク・ゲスト参加リンク =====
// ゲスト参加リンクの入口の組み合わせ（リンクごと。03 §7.1）: ゲスト参加（する・しない）× アカウントでの参加（受けない・承認制・自動承認）
const ENTRANCES = [
  { value: 'guest', label: 'ゲスト参加だけ', guestEnabled: true, accountMode: 'none' },
  { value: 'guest+manual', label: 'ゲスト参加＋アカウント（管理者が承認）', guestEnabled: true, accountMode: 'manual' },
  { value: 'guest+auto', label: 'ゲスト参加＋アカウント（自動で承認）', guestEnabled: true, accountMode: 'auto' },
  { value: 'manual', label: 'アカウントだけ（管理者が承認）', guestEnabled: false, accountMode: 'manual' },
  { value: 'auto', label: 'アカウントだけ（自動で承認）', guestEnabled: false, accountMode: 'auto' },
];
const entranceOf = (l) => ENTRANCES.find((x) => x.guestEnabled === l.guestEnabled && x.accountMode === l.accountMode) || ENTRANCES[0];
const entranceOptions = () => ENTRANCES.map((x) => el('option', { text: x.label, attrs: { value: x.value } }));
const entranceBody = (value) => {
  const x = ENTRANCES.find((o) => o.value === value) || ENTRANCES[0];
  return { guestEnabled: x.guestEnabled, accountMode: x.accountMode };
};

/** リンクの 1 行。使えるリンクは行で写せる（主な操作）。失効は「…」 */
function linkRow(l, revoke, note, { onEntrance = null } = {}) {
  let copy = null;
  // ゲスト参加リンクの入口: 使えるリンクは行で変えられる。使えなくなったものは文字だけ
  let entrance = null;
  if (l.accountMode && l.status === 'active' && onEntrance) {
    entrance = el('select', { class: 'link-entrance', attrs: { 'aria-label': `${l.label || '名前なし'} の入口` }, on: { change: () => onEntrance(l, entrance.value) } }, entranceOptions());
    entrance.value = entranceOf(l).value;
  }
  if (l.status === 'active' && l.url) {
    copy = copyField(l.url);
    copy.classList.add('link-copy');
    copy.querySelector('input').setAttribute('aria-label', `${l.label || '名前なし'} のリンク`);
  }
  return mark(rowItem({
    title: l.label || '（名前なし）',
    // 札は使えなくなったリンクだけ（失効・期限切れ・回数切れ）
    pills: [l.status !== 'active' ? pill(LINK_STATUS[l.status] || l.status, 'off') : null],
    meta: [
      note || null,
      l.approvalMode ? (l.approvalMode === 'auto' ? '自動で承認' : '管理者が承認') : null,
      l.accountMode && !entrance ? entranceOf(l).label : null,
      `期限 ${fmtDateTime(l.expiresAt)}`,
      `使った回数 ${l.useCount} / ${l.maxUses ?? '∞'}`,
      l.status === 'active' && !l.url ? 'リンクを表示できません（作り直してください）' : null,
    ],
    actions: [entrance, copy],
    more: l.status === 'revoked' ? null : [{ label: '失効させる', danger: true, onClick: () => revoke(l) }],
    attrs: { 'data-link': l.id },
  }), l.id);
}

function renderInvites() {
  const revoke = (l) => {
    if (!confirm(`招待リンク「${l.label || '名前なし'}」を失効させますか？ 参加済みのメンバーはそのままです。`)) return;
    run(() => api(A(`/invites/${l.id}`), { method: 'DELETE' }), '失効させました。');
  };
  const usable = state.invites.filter((l) => l.status === 'active');
  const old = state.invites.filter((l) => l.status !== 'active');
  $('ta-invites').replaceChildren(
    rowList(usable.map((l) => linkRow(l, revoke)), old.length ? '使える招待リンクはありません。' : '招待リンクはまだありません。'),
    ...(old.length ? [fold('invites', `失効・期限切れ（${old.length}）`, rowList(old.map((l) => linkRow(l, revoke))))] : []),
  );
}

async function createInvite() {
  const body = {
    label: $('ta-inv-label').value.trim(), approvalMode: $('ta-inv-mode').value, expiresInDays: Number($('ta-inv-days').value) || 14,
    ...($('ta-inv-max').value ? { maxUses: Number($('ta-inv-max').value) } : {}),
  };
  const r = await run(async () => {
    const res = await api(A('/invites'), { method: 'POST', body });
    state.fresh = res.invite && res.invite.id;
    return res;
  }, '招待リンクを作りました。');
  if (r) {
    $('ta-inv-label').value = '';
    $('ta-inv-max').value = '';
    $('ta-inv-new').open = false;
  }
}

function renderGuests() {
  const sel = $('ta-gl-event');
  const keep = sel.value;
  sel.replaceChildren(...eventOptions((e) => e.status !== 'archived').map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  const revoke = (l) => {
    if (!confirm(`ゲスト参加リンク「${l.label || '名前なし'}」を失効させますか？ このリンクで参加したゲストも使えなくなります。`)) return;
    run(() => api(A(`/guest-links/${l.id}`), { method: 'DELETE' }), '失効させました。');
  };
  const onEntrance = (l, value) => run(() => api(A(`/guest-links/${l.id}`), { method: 'PATCH', body: entranceBody(value) }), '入口を変えました。');
  const ent = $('ta-gl-entrance');
  if (!ent.options.length) ent.replaceChildren(...entranceOptions());
  // 使えるリンクは大会ごとに。使えなくなったものは畳んでおく
  const byEvent = state.events
    .map((e) => ({ e, links: state.guestLinks.filter((l) => l.eventId === e.id && l.status === 'active') }))
    .filter((x) => x.links.length);
  const old = state.guestLinks.filter((l) => l.status !== 'active');
  const eventTitle = (id) => (state.events.find((e) => e.id === id) || {}).title || '—';
  $('ta-guests').replaceChildren(
    ...(byEvent.length
      ? byEvent.map(({ e, links }) => el('div', { attrs: { 'data-event': e.slug } }, [listTitle(e.title), rowList(links.map((l) => linkRow(l, revoke, null, { onEntrance })))]))
      : [el('p', { class: 'muted', text: old.length ? '使えるゲスト参加リンクはありません。' : 'ゲスト参加リンクはまだありません。' })]),
    ...(old.length ? [fold('guests', `失効・期限切れ（${old.length}）`, rowList(old.map((l) => linkRow(l, revoke, `大会「${eventTitle(l.eventId)}」`))))] : []),
  );
}

async function createGuestLink() {
  if (!$('ta-gl-event').value) { say('大会を選んでください（終了した大会には作れません）。'); return; }
  const body = {
    // 期間が空なら送らない（サーバが大会の終わりまでにする。最長 30 日。03 §7）
    eventId: $('ta-gl-event').value, label: $('ta-gl-label').value.trim(), ...entranceBody($('ta-gl-entrance').value),
    ...(Number($('ta-gl-days').value) > 0 ? { expiresInDays: Number($('ta-gl-days').value) } : {}),
    ...($('ta-gl-max').value ? { maxUses: Number($('ta-gl-max').value) } : {}),
  };
  const r = await run(async () => {
    const res = await api(A('/guest-links'), { method: 'POST', body });
    state.fresh = res.guestLink && res.guestLink.id;
    return res;
  }, 'ゲスト参加リンクを作りました。');
  if (r) {
    $('ta-gl-label').value = '';
    $('ta-gl-max').value = '';
    $('ta-gl-entrance').value = ENTRANCES[0].value;
    $('ta-gl-new').open = false;
  }
}

// ===== デバイス =====
const serverOptions = () => (state.settings ? state.settings.mediaServers : []).map((s) => ({ value: s.id, label: `${s.name}${s.isDefault ? '（既定）' : ''}${s.status !== 'active' ? `（${STATUS_LABELS.server[s.status]}）` : ''}` }));
const iotOptions = () => (state.settings ? state.settings.iotNumbers : []).map((n) => ({ value: String(n), label: String(n) }));

function renderDevices() {
  const outs = state.devices.filter((d) => d.ioClass !== 'input');
  const ins = state.devices.filter((d) => d.ioClass === 'input');
  $('ta-devices').replaceChildren(...(state.devices.length ? [
    listTitle(`出力デバイス（${outs.length}）`, '会場モニター・発表者モニター。大会のトラックに割り当てて使います'),
    rowList(outs.map(deviceRow), 'ありません。'),
    listTitle(`入力デバイス（${ins.length}）`, 'NanoKVM・PIP の画像の送出。大会に括り付けると、その大会で選べます'),
    rowList(ins.map(deviceRow), 'ありません。'),
  ] : [el('p', { class: 'muted', text: 'デバイスはまだありません。' })]));
  if (lcd) lcd.sync(state.devices); // 発表者モニターがある間だけ、状態の文言を取り直す
}

/** 割当の要約（行に出す。開かなくても分かるように） */
function assignmentText(d) {
  const a = d.assignment;
  if (!a) return '割当なし';
  const mode = d.kind === 'kiosk' ? `・${(DISPLAY_MODES.find((m) => m.value === a.displayMode) || {}).label || a.displayMode}` : '';
  return `割当: 大会「${a.eventTitle}」・トラック「${a.trackName}」・${a.mode === 'fixed_program' ? `演目「${a.programTitle}」に固定` : 'オンエアに追従'}${mode}`;
}

// NanoKVM のキーの再発行・停止・削除で、中継サーバに届かず配信中の接続を外せなかった（応答の kicked: false。2026-12-01）。
// 操作そのものは成功しているが、前の接続が残っているので、「切れた」と思い込まないように必ず出す
const KICK_FAILED = '中継サーバに届かず、配信中の接続を切れませんでした。つながり次第、自動で切ります。';

function deviceRow(d) {
  const patch = (body, text) => run(() => api(A(`/devices/${d.id}`), { method: 'PATCH', body }), text);
  // 停止・削除: 終わった後に、配信中の接続を切れたかを添える（切れなかったら、誤りの色で出す）
  const stopping = async (fn, text) => {
    const r = await run(fn);
    if (!r) return;
    if (r.kicked === false) say(`${text}ただし、${KICK_FAILED}`);
    else say(text, false);
  };
  // 札は、ふつうでない状態（停止中・キーなし）と配信中だけ（有効・キーありまで並べると見分けにくい。09 §3.3）
  const pills = [
    d.status !== 'active' ? statusPill('device', d.status) : null,
    d.kind !== 'lcd' && !d.hasKey ? pill('キーなし', 'off') : null,
    d.kind === 'nanokvm' && d.live ? pill('配信中', 'visible') : null,
  ];
  // 再発行・停止で、前のキーで出していたものも止まる（NanoKVM は中継サーバから外れ、オーバーレイ送出は前の画像が消える。2026-12-01）
  const alsoStops = { kiosk: '表示中のキオスクも切れます', nanokvm: '配信中の接続も切れます', overlay: '前に送られた PIP の画像も消えます' }[d.kind];
  const issueKey = async () => {
    if (d.hasKey && !confirm(`${d.name} のキーを発行し直しますか？ 前のキーは使えなくなり、${d.kind === 'kiosk' ? alsoStops : `${alsoStops}。機器の設定の入れ替えが要ります`}。`)) return;
    // キーを先に出してから読み直す（読み直しが失敗しても、発行したキーは見られる。前のキーはもう使えないため）
    const r = await call(() => api(A(`/devices/${d.id}/key`), { method: 'POST' }));
    if (r) {
      showOnce($('ta-secret'), {
        title: `${d.name} のキー`,
        items: [{ label: 'デバイスのキー', value: r.key }, ...(r.kioskUrl ? [{ label: 'キオスクの起動 URL（ラズパイのブラウザで開く）', value: r.kioskUrl }] : [])],
        // 切れなかったことは、消えない方（キーの表示）にも書く（下の知らせは 15 秒で消える）
        note: `この表示は 1 回だけです。機器の設定に写してください。${r.kicked === false ? `\n${KICK_FAILED}` : ''}`,
      });
      // 読み直しの誤りで上書きしない（切れなかったことの方を残す）
      if (r.kicked === false) say(`キーは発行し直しました。ただし、${KICK_FAILED}`);
      loadAll().catch((e) => { if (r.kicked !== false) say(failText(e)); });
    }
  };
  // まだキーが無い機器は「キーを発行」が次の手順（行に出す）。発行し直しは「…」
  const needKey = d.kind !== 'lcd' && !d.hasKey;
  return mark(rowItem({
    title: d.name,
    pills,
    meta: [
      KIND_LABELS[d.kind] || d.kind,
      d.kind === 'lcd' ? iotNumberText(d.iotNumber) : null, // 発表者モニターの宛先（v1 と同じ「#16」）
      d.ioClass === 'input'
        ? `括り付け: ${(d.events || []).map((b) => b.title).join('、') || 'なし'}`
        : el('span', { attrs: { 'data-assignment': '' }, text: assignmentText(d) }),
      `最終接続 ${fmtDateTime(d.lastSeenAt)}`,
      // 送信の状態（5 秒ごとに文言だけ取り直す。data-lcd-status）
      d.kind === 'lcd' ? lcdStatusNode(d.lcd, d.id) : null,
    ],
    actions: [needKey ? btn('キーを発行', issueKey, 'btn ghost small go') : null],
    details: () => devicePanel(d, patch),
    detailsLabel: '設定',
    ...remember(`device:${d.id}`),
    more: [
      needKey || d.kind === 'lcd' ? null : { label: 'キーを発行し直す', onClick: issueKey },
      {
        label: '名前を変える',
        onClick: () => {
          const name = prompt('デバイスの名前', d.name);
          if (name === null || !name.trim()) return;
          patch({ name: name.trim() }, '名前を変えました。');
        },
      },
      d.status === 'active'
        ? {
          label: '停止',
          onClick: () => {
            if (!confirm(`${d.name} を停止しますか？ キーが使えなくなり、${alsoStops || '表示中の画面も切れます'}。`)) return;
            stopping(() => api(A(`/devices/${d.id}`), { method: 'PATCH', body: { status: 'disabled' } }), '停止しました。');
          },
        }
        : { label: '再開', onClick: () => patch({ status: 'active' }, '再開しました。') },
      {
        label: '削除',
        danger: true,
        onClick: () => {
          if (!confirm(`${d.name} を削除しますか？ 括り付け・割当も消えます。`)) return;
          stopping(() => api(A(`/devices/${d.id}`), { method: 'DELETE' }), '削除しました。');
        },
      },
    ],
    attrs: { 'data-device': d.code },
  }), d.id);
}

/** デバイスの設定（行を開いて出す）: 割当か括り付けと、種類ごとの設定 */
function devicePanel(d, patch) {
  const parts = [d.ioClass === 'input' ? bindingsBlock(d) : assignmentBlock(d)];
  if (d.ioClass !== 'input') parts[0].classList.add('wide'); // 割当は欄が多いので全幅
  const setting = (title, control, save, note) => group(title, [el('div', { class: 'row' }, [control, btn('保存', save)])], note);
  if (d.kind === 'nanokvm') {
    const s = select(serverOptions(), d.mediaServerId, { 'aria-label': `${d.name} のホームの中継サーバ` });
    parts.push(setting('ホームの中継サーバ', s, () => patch({ mediaServerId: s.value }, 'ホームの中継サーバを変えました（配信中なら、つなぎ直すと新しいサーバへ）。'),
      '配信中なら、つなぎ直したときに新しいサーバへ移ります。'));
  }
  if (d.kind === 'lcd') {
    // 発表者モニターには IoT 番号が必ず要る（DB の制約）ので「未設定」は選ばせない（番号の付け替えだけ）
    const s = select(iotOptions(), String(d.iotNumber), { 'aria-label': `${d.name} の IoT 番号` });
    parts.push(setting('IoT 番号', s, () => patch({ iotNumber: Number(s.value) }, 'IoT 番号を変えました。')));
  }
  if (d.kind === 'kiosk') {
    const n = input(d.dmScale ?? 1, { type: 'number', min: '0.5', max: '4', step: '0.1', 'aria-label': `${d.name} の流れるコメントの大きさ` });
    parts.push(setting('流れるコメントの大きさ（倍）', n, () => patch({ dmScale: Number(n.value) }, '流れるコメントの大きさを変えました。'),
      '表示中の画面にも反映されます。'));
  }
  // 識別子（code。08 §2）は行に出さず、開いた欄の下に小さく（機器の設定・問い合わせで要るときだけ見る。2026-12-02）
  parts.push(el('p', { class: 'muted wide dev-code', text: `識別子（code）: ${d.code}` }));
  return el('div', { class: 'panel-grid two' }, parts);
}

/** 入力デバイス: 括り付けた大会（複数） */
function bindingsBlock(d) {
  const bound = d.events || [];
  const pick = select([{ value: '', label: '大会を選ぶ' }, ...eventOptions((e) => !bound.some((b) => b.id === e.id))], '', { 'aria-label': `${d.name} を括り付ける大会` });
  return group('括り付けた大会', [
    el('div', { class: 'tags' }, bound.length ? bound.map((b) => tag(b.title, () => {
      if (!confirm(`${d.name} を「${b.title}」から外しますか？ その大会でこの機器を入力ソースにしていた演目は画面共有に戻ります。`)) return;
      run(() => api(A(`/devices/${d.id}/events/${b.id}`), { method: 'DELETE' }), '外しました。');
    }, `${b.title} から外す`)) : [el('span', { class: 'muted', text: 'まだありません。' })]),
    el('div', { class: 'row' }, [pick, btn('括り付け', () => {
      if (!pick.value) { say('大会を選んでください。'); return; }
      run(() => api(A(`/devices/${d.id}/events/${pick.value}`), { method: 'PUT' }), '括り付けました。');
    }, 'btn small')]),
  ], 'その大会の入力ソース・PIP の送出元に選べます。');
}

/** 大会のトラック・演目（割当の選択肢。テナント管理者は大会の管理の API を使える）。失敗したものは覚えない */
async function eventDetail(eventId) {
  if (!state.eventDetails.has(eventId)) {
    const e = state.events.find((x) => x.id === eventId);
    const p = api(T(`/e/${enc(e.slug)}/manage`));
    p.catch(() => state.eventDetails.delete(eventId));
    state.eventDetails.set(eventId, p);
  }
  return state.eventDetails.get(eventId);
}

/** 出力デバイス: 割当（1 つ）。トラック追従か演目固定、キオスクは表示モードも */
function assignmentBlock(d) {
  const a = d.assignment;
  const evSel = select([{ value: '', label: '大会を選ぶ' }, ...eventOptions()], a ? a.eventId : '', { 'aria-label': `${d.name} を割り当てる大会` });
  const trSel = select([], undefined, { 'aria-label': `${d.name} を割り当てるトラック` });
  const prSel = select([], undefined, { 'aria-label': `${d.name} の演目の固定` });
  const modeSel = d.kind === 'kiosk' ? select(DISPLAY_MODES, a ? a.displayMode : 'live', { 'aria-label': `${d.name} の表示モード` }) : null;
  let seq = 0; // 大会を続けて選び直したとき、前の取得の結果で上書きしない
  const fill = async () => {
    const mine = ++seq;
    trSel.replaceChildren();
    prSel.replaceChildren();
    if (!evSel.value) return;
    let detail;
    try {
      detail = await eventDetail(evSel.value);
    } catch (e) {
      say(failText(e));
      return;
    }
    if (mine !== seq) return;
    trSel.replaceChildren(...detail.tracks.map((t) => el('option', { text: t.name, attrs: { value: t.id } })));
    if (a && a.eventId === evSel.value) trSel.value = a.trackId;
    const fillPrograms = () => {
      const list = detail.programs.filter((p) => p.trackId === trSel.value);
      prSel.replaceChildren(el('option', { text: 'オンエアに追従', attrs: { value: '' } }), ...list.map((p) => el('option', { text: `演目「${p.title}」に固定`, attrs: { value: p.id } })));
      if (a && a.eventId === evSel.value && a.programId && list.some((p) => p.id === a.programId)) prSel.value = a.programId;
    };
    fillPrograms();
    trSel.onchange = fillPrograms;
  };
  evSel.addEventListener('change', fill);
  if (a) fill();
  return group('割当', [
    el('div', { class: 'form-grid' }, [
      field('大会', evSel), field('トラック', trSel), field('演目', prSel), modeSel ? field('表示モード', modeSel) : null,
    ].filter(Boolean)),
    el('div', { class: 'row' }, [btn('割り当てる', () => {
      if (!evSel.value || !trSel.value) { say('大会とトラックを選んでください。'); return; }
      const body = { eventId: evSel.value, trackId: trSel.value, ...(prSel.value ? { programId: prSel.value } : {}), ...(modeSel ? { displayMode: modeSel.value } : {}) };
      run(() => api(A(`/devices/${d.id}/assignment`), { method: 'PUT', body }), '割り当てました。');
    }, 'btn small'), a ? btn('割当を解除', () => {
      if (!confirm(`${d.name} の割当を解除しますか？ 表示中の画面は待機に戻ります。`)) return;
      run(() => api(A(`/devices/${d.id}/assignment`), { method: 'DELETE' }), '割当を解除しました。');
    }) : null].filter(Boolean)),
  ], '1 つの大会のトラックに割り当てます。');
}

function syncDeviceForm() {
  const kind = $('ta-dv-kind').value;
  $('ta-dv-server-box').classList.toggle('hidden', kind !== 'nanokvm');
  $('ta-dv-iot-box').classList.toggle('hidden', kind !== 'lcd');
  const srv = $('ta-dv-server');
  const keepS = srv.value;
  srv.replaceChildren(...serverOptions().map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  const def = (state.settings ? state.settings.mediaServers : []).find((s) => s.isDefault);
  srv.value = keepS || (def ? def.id : (srv.options[0] || {}).value || '');
  const iot = $('ta-dv-iot');
  const keepI = iot.value;
  iot.replaceChildren(el('option', { text: '未設定', attrs: { value: '' } }), ...iotOptions().map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  if (keepI) iot.value = keepI;
}

async function createDevice() {
  const kind = $('ta-dv-kind').value;
  const body = { kind, name: $('ta-dv-name').value.trim() };
  if (kind === 'nanokvm' && $('ta-dv-server').value) body.mediaServerId = $('ta-dv-server').value;
  if (kind === 'lcd' && $('ta-dv-iot').value) body.iotNumber = Number($('ta-dv-iot').value);
  const r = await run(async () => {
    const res = await api(A('/devices'), { method: 'POST', body });
    if (res.device) {
      state.fresh = res.device.id;
      state.open = `device:${res.device.id}`; // 次の手順（割当・括り付け）が見えるように開いておく
    }
    return res;
  }, `「${body.name}」を登録しました。${kind === 'lcd' ? '大会に割り当ててください。' : 'キーを発行して機器に設定してください。'}`);
  if (r) {
    $('ta-dv-name').value = '';
    $('ta-dv-new').open = false;
  }
}

// ===== 設定 =====
function renderSettings() {
  const s = state.settings;
  $('ta-set-notice').value = s.settings.posterNotice ?? '';
  $('ta-set-notice-default').checked = s.settings.posterNotice === null;
  $('ta-set-ng').value = s.settings.ngWordMode;
  $('ta-set-quality').replaceChildren(...STREAM_QUALITY_PRESETS.map((p) => el('option', { text: p.label, attrs: { value: p.value } })));
  $('ta-set-quality').value = s.settings.streamQuality;
  const def = s.mediaServers.find((m) => m.isDefault);
  $('ta-set-server').replaceChildren(...(def ? [] : [el('option', { text: '未設定', attrs: { value: '' } })]), ...serverOptions().map((o) => el('option', { text: o.label, attrs: { value: o.value } })));
  $('ta-set-server').value = def ? def.id : '';
  $('ta-set-video').value = s.settings.viewerVideo === false ? 'off' : 'on';
  $('ta-set-presenter-edit').value = s.settings.presenterEdit === true ? 'on' : 'off';
  // コメントの印（発表者・運営・ゲスト。大会ごとにも決められる。09 §7.13）
  for (const k of BADGE_KINDS) $(`ta-set-badge-${k}`).value = (s.settings.commentBadges || {})[k] === true ? 'on' : 'off';
  // 投稿者の ID を視聴のコメント一覧に出すか（大会ごとにも決められる。モデレーション画面には常に出る。09 §7.14）
  $('ta-set-author-id').value = s.settings.commentAuthorId === true ? 'on' : 'off';
  // 書きかけの欄は、サーバの値で上書きしない（NG 語の追加などの読み直しで消えない）。書きかけがあれば保存の帯を出したまま
  restoreDrafts($('ta-set-form'));
  $('ta-set-notice').disabled = $('ta-set-notice-default').checked;
  settingsBar.saveButton.disabled = false; // 読み込むまでは保存できない（既定の値で上書きしないように）
  if (hasDrafts('ta-set-')) settingsBar.show();
  else settingsBar.hide();
  $('ta-ng').replaceChildren(...(state.ngWords.length
    ? [el('div', { class: 'tags' }, state.ngWords.map((w) => tag(w.word, () => run(() => api(A(`/ng-words/${w.id}`), { method: 'DELETE' }), 'NG 語を消しました。'), `NG 語「${w.word}」を消す`)))]
    : [el('p', { class: 'muted', text: 'NG 語はまだありません。' })]));
  syncDeviceForm();
}

async function saveSettings() {
  const body = {
    posterNotice: $('ta-set-notice-default').checked ? null : $('ta-set-notice').value,
    ngWordMode: $('ta-set-ng').value,
    streamQuality: $('ta-set-quality').value,
    viewerVideo: $('ta-set-video').value !== 'off',
    presenterEdit: $('ta-set-presenter-edit').value === 'on',
    commentBadges: Object.fromEntries(BADGE_KINDS.map((k) => [k, $(`ta-set-badge-${k}`).value === 'on'])),
    commentAuthorId: $('ta-set-author-id').value === 'on',
    ...($('ta-set-server').value ? { defaultMediaServerId: $('ta-set-server').value } : {}),
  };
  return run(async () => {
    const r = await api(A('/settings'), { method: 'PATCH', body });
    clearDrafts('ta-set-'); // 保存できた: 次の描画からサーバの値を出す
    return r;
  }, '設定を保存しました。');
}

/** 「元に戻す」: 書きかけを捨てて、読み込んだ値に戻す */
function resetSettings() {
  clearDrafts('ta-set-');
  renderSettings();
}

async function addNgWord() {
  const word = $('ta-ng-word').value.trim();
  if (!word) return;
  const r = await run(() => api(A('/ng-words'), { method: 'POST', body: { word } }), `NG 語「${word}」を追加しました。`);
  if (r) $('ta-ng-word').value = '';
}

async function main() {
  applyTheme();
  tabs($('ta-tabs'), [
    { id: 'events', label: '大会', node: $('tab-events') },
    { id: 'members', label: 'メンバー', node: $('tab-members') },
    { id: 'invites', label: '招待リンク', node: $('tab-invites') },
    { id: 'guests', label: 'ゲスト参加リンク', node: $('tab-guests') },
    { id: 'devices', label: 'デバイス', node: $('tab-devices') },
    { id: 'settings', label: '設定', node: $('tab-settings') },
  ]);
  for (const box of document.querySelectorAll('details.create-box')) wireCreateBox(box);
  $('ta-email-note').textContent = EMAIL_NOTE; // メールは本人の申告（「未確認」は付けない。03 §2）
  settingsBar = saveBar($('ta-set-form'), { onSave: saveSettings, onReset: resetSettings, saveId: 'ta-set-save', disabled: true });
  $('ta-set-form').appendChild(settingsBar.node);
  $('ta-ev-create').addEventListener('click', createEvent);
  $('ta-inv-create').addEventListener('click', createInvite);
  $('ta-gl-create').addEventListener('click', createGuestLink);
  $('ta-dv-kind').addEventListener('change', syncDeviceForm);
  $('ta-dv-create').addEventListener('click', createDevice);
  $('ta-set-notice-default').addEventListener('change', () => { $('ta-set-notice').disabled = $('ta-set-notice-default').checked; });
  $('ta-ng-add').addEventListener('click', addNgWord);
  $('ta-ng-word').addEventListener('keydown', (e) => { if (isEnterKey(e)) addNgWord(); });
  lcd = lcdPoller(() => api(A('/devices')));
  try {
    state.me = await api('/api/me');
    await loadAll();
  } catch (e) {
    say(failText(e));
  }
}

main();
