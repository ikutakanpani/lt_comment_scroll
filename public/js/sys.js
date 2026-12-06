// サーバ管理（/sys。サーバ管理者だけ）。仕様: doc/v2/09_portal_pwa.md §2.12・§3.2・§3.3、06 §2.8、07 §2・§3・§9、03 §11
//   テナント（作成・名前・停止・テナント管理者・使える中継サーバと既定・IoT 番号）、中継サーバ（登録・変更・状態・疎通確認・
//   変換キー・削除）、アカウント（探す・停止・回復リンク）、サーバの設定（サイト名・規約・プライバシーポリシー・注意書きの既定）、
//   メトリクス（LT サーバと中継サーバの状態。js/sys-metrics.js。07 §18）。
//   並べ方（09 §3.2）: 一覧は 1 行 1 件。主な操作だけを行に出し、ほかは「…」（削除は赤い文字で、確かめる）。テナントの管理者・
//   中継サーバ・IoT 番号と、中継サーバの変更は、行を開いて出す（開くのは 1 度に 1 つ）。作る欄は「＋」で開く。
//   サーバの設定は見出しで分け、変えたら下の帯で保存する（最初の読み込みが終わるまでは保存・ひな形を押せない）。
//   区分を足すとき（例: 外部 SSO）は、下の SECTIONS に 1 行と、sys.html に <section id="tab-{id}" class="hidden"> を足す。
//   テナントの中身（メンバー・大会）は、自分をテナント管理者に加えてからテナント管理の画面で扱う（立ち入り。D-15）。
import { api, applyTheme, el, isEnterKey } from './common.js';
import {
  btn, checkbox, clearDrafts, emailView, failText, field, fmtDateTime, group, input, messenger, pickPerson, pill, restoreDrafts, rowItem, rowList,
  runner, saveBar, showOnce, statusPill, STATUS_LABELS, tabs, wireCreateBox,
} from './admin-kit.js';
import { renderSso } from './sys-sso.js';
import { createMetricsView } from './sys-metrics.js';

// 区分（PC は左のメニュー、スマホは題名の下のタブ。09 §3.2）。id は sys.html の <section id="tab-{id}">
const SECTIONS = [
  { id: 'tenants', label: 'テナント' },
  { id: 'servers', label: '中継サーバ' },
  { id: 'users', label: 'アカウント' },
  { id: 'settings', label: 'サーバの設定' },
  { id: 'sso', label: '外部 SSO' }, // Google・GitHub（03 §9.1。js/sys-sso.js）
  { id: 'metrics', label: 'メトリクス' }, // LT サーバと中継サーバの状態（07 §18。js/sys-metrics.js）
];

const $ = (id) => document.getElementById(id);
const say = messenger($('s-msg'));
const state = {
  me: null, tenants: [], servers: [], users: [], query: '', settings: null,
  open: null, // 開いている行（'tenant:ID'・'server:ID'）。読み直しても開いたまま
  fresh: null, // 作ったばかりの行の ID（少しの間だけ色を付ける）
};
let settingsBar = null; // サーバの設定の「変更があります［保存］［元に戻す］」
// サーバを先に読む（テナントの行が、許可の選択肢に中継サーバの一覧を使う）
const reloadAll = async () => { await loadServers(); await loadTenants(); };
const run = runner(say, reloadAll);
const call = runner(say, null);
const enc = encodeURIComponent;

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
/** 作ったばかりの行を見えるところへ（色は少しの間だけ） */
function showFresh(box) {
  const row = box.querySelector('.arow.fresh');
  if (!row) return;
  state.fresh = null;
  if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
}

// ===== テナント =====
async function loadTenants() {
  state.tenants = (await api('/api/sys/tenants')).tenants;
  renderTenants();
}

function renderTenants() {
  $('s-tenants').replaceChildren(rowList(state.tenants.map(tenantRow), 'テナントはまだありません。「＋ テナントを作る」から作れます。'));
  showFresh($('s-tenants'));
}

function tenantRow(t) {
  const amAdmin = t.admins.some((a) => a.userId === state.me.user.id);
  return mark(rowItem({
    title: t.name,
    pills: [t.status !== 'active' ? statusPill('tenant', t.status) : null], // 札は停止中だけ
    meta: [
      el('span', { class: 'mono', text: t.slug }),
      `メンバー ${t.members}・承認待ち ${t.pending}・大会 ${t.events}`,
      t.admins.length ? `管理者: ${t.admins.map((a) => a.nickname).join('、')}` : el('span', { class: 'warn-text', text: 'テナント管理者がいません' }),
      `作成 ${fmtDateTime(t.createdAt)}`,
    ],
    // 立ち入りの後は「テナント管理へ」の入口（行の主な操作）
    actions: [amAdmin ? el('a', { class: 'btn ghost small go', text: 'テナント管理へ', attrs: { href: `/t/${enc(t.slug)}/admin` } }) : null],
    details: () => tenantPanel(t),
    detailsLabel: '設定',
    ...remember(`tenant:${t.id}`),
    more: [
      {
        label: '名前を変える',
        onClick: () => {
          const name = prompt('テナントの名前', t.name);
          if (name === null || !name.trim()) return;
          run(() => api(`/api/sys/tenants/${t.id}`, { method: 'PATCH', body: { name: name.trim() } }), '名前を変えました。');
        },
      },
      t.status === 'active'
        ? {
          label: '停止',
          onClick: () => {
            if (!confirm(`「${t.name}」を停止しますか？ メンバーはこのテナントの画面を使えなくなり、開いている画面も切れます。`)) return;
            run(() => api(`/api/sys/tenants/${t.id}`, { method: 'PATCH', body: { status: 'suspended' } }), '停止しました。');
          },
        }
        : { label: '再開', onClick: () => run(() => api(`/api/sys/tenants/${t.id}`, { method: 'PATCH', body: { status: 'active' } }), '再開しました。') },
      amAdmin ? null : {
        label: '自分をテナント管理者に加える（立ち入り）',
        onClick: () => {
          if (!confirm(`「${t.name}」のテナント管理者に自分を加えますか？（記録に残ります）`)) return;
          run(() => api(`/api/sys/tenants/${t.id}/admins`, { method: 'POST', body: { userId: state.me.user.id } }), 'テナント管理者に加えました。');
        },
      },
    ],
    attrs: { 'data-tenant': t.slug },
  }), t.id);
}

/** テナントの設定（行を開いて出す）: テナント管理者・使える中継サーバ・IoT 番号 */
function tenantPanel(t) {
  const wrap = el('div', { class: 'panel-grid two' }, [adminsBlock(t), serversBlock(t), iotBlock(t)]);
  // ほかの保存で描き直しても、書きかけ（IoT 番号・中継サーバの印）は残す
  restoreDrafts(wrap);
  return wrap;
}

function adminsBlock(t) {
  // アカウントの一覧から選ぶ（重ねて出すダイアログ。09 §7.10）。全テナントの有効なアカウントが相手。
  // 1 度に届くのは 200 件まで（GET /api/sys/users）。それより多いときは、打った文字でサーバに探させる
  const USERS_MAX = 200;
  const pick = btn('＋ テナント管理者を選ぶ', () => pickPerson({
    title: `テナント管理者を選ぶ — ${t.name}`,
    placeholder: '名前・メールアドレスで絞り込む',
    emptyText: '有効なアカウントがありません。',
    load: async (text) => {
      const r = await api(`/api/sys/users?q=${enc(text)}`);
      const items = r.users.filter((u) => u.status === 'active')
        .map((u) => ({ id: u.id, nickname: u.nickname, email: u.email || '', memberships: u.memberships }))
        .sort((a, b) => a.nickname.localeCompare(b.nickname, 'ja'));
      return { items, more: r.users.length >= USERS_MAX };
    },
    isTaken: (u) => t.admins.some((a) => a.userId === u.id),
    onPick: (u) => {
      const banned = u.memberships.some((m) => m.slug === t.slug && m.status === 'banned');
      const member = u.memberships.some((m) => m.slug === t.slug && m.status === 'active');
      const lines = [`${u.nickname}（${u.email}。メールアドレスは本人の申告で、確かめていません）を「${t.name}」のテナント管理者にしますか？`];
      if (banned) lines.push('この人はこのテナントで参加禁止です。解除して指名します。');
      else if (!member) lines.push('この人はまだメンバーではありません。参加中のメンバーとしても加えます。');
      if (!confirm(lines.join('\n'))) return false;
      return run(() => api(`/api/sys/tenants/${t.id}/admins`, { method: 'POST', body: { userId: u.id, force: banned } }), `${u.nickname} をテナント管理者にしました。`);
    },
    opener: () => document.querySelector(`[data-tenant="${t.slug}"] [data-pick]`),
  }), 'btn ghost small', { 'data-pick': '', 'aria-haspopup': 'dialog' });
  return group('テナント管理者', [
    el('div', { class: 'tags' }, t.admins.length ? t.admins.map((a) => el('span', { class: 'tag' }, [
      el('span', { text: a.nickname }),
      el('button', {
        text: '×',
        attrs: { type: 'button', 'aria-label': `${a.nickname} をテナント管理者から外す` },
        on: {
          click: () => {
            if (!confirm(`${a.nickname} をテナント管理者から外しますか？`)) return;
            run(() => api(`/api/sys/tenants/${t.id}/admins/${a.userId}`, { method: 'DELETE' }), '外しました。');
          },
        },
      }),
    ])) : [el('span', { class: 'muted', text: 'いません（指名してください）。' })]),
    el('div', { class: 'row' }, [pick]),
  ]);
}

function serversBlock(t) {
  const allowed = new Map(t.mediaServers.map((s) => [s.id, s]));
  const rows = state.servers.map((s) => {
    const c = checkbox(`${s.name}（${STATUS_LABELS.server[s.status]}）`, allowed.has(s.id), { 'data-server': s.id, 'data-draft': `t:${t.id}:srv:${s.id}` });
    const r = el('input', { attrs: { type: 'radio', name: `default-${t.id}`, value: s.id, 'aria-label': `${s.name} を既定にする`, 'data-draft': `t:${t.id}:def:${s.id}` } });
    r.checked = !!(allowed.get(s.id) || {}).isDefault;
    return { s, c, r, node: el('div', { class: 'row' }, [c.node, el('label', { class: 'check' }, [r, el('span', { text: '既定' })])]) };
  });
  const save = btn('中継サーバを保存', () => {
    const chosen = rows.filter((x) => x.c.box.checked);
    const def = rows.find((x) => x.r.checked);
    if (def && !def.c.box.checked) { say('既定にするサーバにも、使える印を付けてください。'); return; }
    run(async () => {
      const res = await api(`/api/sys/tenants/${t.id}/media-servers`, {
        method: 'PUT', body: { servers: chosen.map((x) => ({ id: x.s.id, isDefault: x.r.checked })) },
      });
      clearDrafts(`t:${t.id}:srv:`, `t:${t.id}:def:`);
      return res;
    }, '中継サーバの許可を保存しました。');
  });
  return group('使える中継サーバ', [
    ...(rows.length ? rows.map((x) => x.node) : [el('p', { class: 'muted', text: '中継サーバが登録されていません（「中継サーバ」の区分で登録）。' })]),
    rows.length ? el('div', { class: 'row' }, [save]) : null,
  ].filter(Boolean), '既定は 1 つ。演目・NanoKVM が使っているサーバは外せません。');
}

function iotBlock(t) {
  const box = input(t.iotNumbers.join(', '), { 'aria-label': `${t.name} の IoT 番号`, placeholder: '例 101, 102', class: 'grow', 'data-draft': `t:${t.id}:iot` });
  const save = btn('IoT 番号を保存', () => {
    const nums = box.value.split(/[\s,、]+/).filter(Boolean).map(Number);
    if (nums.some((n) => !Number.isInteger(n) || n < 1)) { say('IoT 番号は 1 以上の整数を、カンマで区切って入力してください。'); return; }
    run(async () => {
      const res = await api(`/api/sys/tenants/${t.id}/iot-numbers`, { method: 'PUT', body: { numbers: nums } });
      clearDrafts(`t:${t.id}:iot`);
      return res;
    }, 'IoT 番号を保存しました。');
  });
  return group('発表者モニターの IoT 番号', [el('div', { class: 'row' }, [box, save])], '1 つの番号は 1 テナントだけ。カンマで区切って入力します。');
}

async function createTenant() {
  const slug = $('s-t-slug').value.trim();
  const name = $('s-t-name').value.trim();
  const ok = await run(async () => {
    const res = await api('/api/sys/tenants', { method: 'POST', body: { slug, name } });
    if (res.tenant) {
      state.fresh = res.tenant.id;
      state.open = `tenant:${res.tenant.id}`; // 次の手順（テナント管理者の指名・中継サーバの許可）が見えるように開いておく
    }
    return res;
  }, `テナント「${name}」を作りました。次にテナント管理者を指名し、中継サーバを許可してください。`);
  if (ok) {
    $('s-t-slug').value = '';
    $('s-t-name').value = '';
    $('s-t-new').open = false;
  }
}

// ===== 中継サーバ =====
async function loadServers() {
  state.servers = (await api('/api/sys/media-servers')).mediaServers;
  renderServers();
}

function renderServers() {
  $('s-servers').replaceChildren(rowList(state.servers.map(serverRow), '中継サーバはまだありません。「＋ 中継サーバを登録する」から登録できます。'));
  showFresh($('s-servers'));
}

function healthPill(st) {
  if (!st || st.up === null || st.up === undefined) return pill('照合はまだ');
  return st.up ? pill('応答あり', 'visible') : pill(`応答なし（${st.failures} 回）`, 'off');
}

function serverRow(s) {
  const st = s.state || {};
  const result = el('span', { class: 'muted hidden', attrs: { 'data-test-result': '' } });
  const test = async () => {
    result.textContent = '確かめています…';
    result.className = 'muted';
    const r = await call(() => api(`/api/sys/media-servers/${s.id}/test`, { method: 'POST' }));
    if (!r) { result.classList.add('hidden'); return; }
    result.textContent = r.ok ? `つながりました（部屋 ${r.rooms}・${r.ms} ms）` : `つながりません: ${r.error}（${r.ms} ms）`;
    result.className = r.ok ? 'muted' : 'warn-text';
  };
  const issueKey = async () => {
    const again = s.has_preview_key ? '前のキーは使えなくなります（縮小変換のプログラムの設定も入れ替えが要ります）。' : '';
    if (!confirm(`「${s.name}」の変換キー（一括プレビューの縮小変換用）を発行しますか？ ${again}`)) return;
    // キーを先に出してから読み直す（読み直しが失敗しても、発行したキーは見られる）
    const r = await call(() => api(`/api/sys/media-servers/${s.id}/preview-key`, { method: 'POST' }));
    if (r) {
      showOnce($('s-secret'), { title: `「${s.name}」の変換キー`, items: [{ label: '変換キー', value: r.previewKey }], note: 'この表示は 1 回だけです。縮小変換のプログラムの設定に写してください。' });
      reloadAll().catch((e) => say(failText(e)));
    }
  };
  // 合成キー（サーバ合成の合成プログラム用。16 §6.1）
  const issueComposeKey = async () => {
    const again = s.has_compose_key ? '前のキーは使えなくなります（合成プログラムの設定も入れ替えが要ります）。' : 'このサーバを既定にしたトラックは、合成プログラムが動いていればサーバ合成になります。';
    if (!confirm(`「${s.name}」の合成キー（サーバ合成の合成プログラム用）を発行しますか？ ${again}`)) return;
    const r = await call(() => api(`/api/sys/media-servers/${s.id}/compose-key`, { method: 'POST' }));
    if (r) {
      showOnce($('s-secret'), { title: `「${s.name}」の合成キー`, items: [{ label: '合成キー', value: r.composeKey }], note: 'この表示は 1 回だけです。合成プログラム（stage-compositor）の設定に写してください。' });
      reloadAll().catch((e) => say(failText(e)));
    }
  };
  const removeComposeKey = () => {
    if (!confirm(`「${s.name}」の合成キーを消しますか？ このサーバはサーバ合成をしなくなり、トラックは端末合成に戻ります。`)) return;
    run(() => api(`/api/sys/media-servers/${s.id}/compose-key`, { method: 'DELETE' }), '合成キーを消しました。');
  };
  const composeText = () => {
    if (!s.has_compose_key) return 'サーバ合成 なし';
    const c = st.compose;
    if (!c) return 'サーバ合成 キーあり';
    if (!c.alive) return 'サーバ合成 応答なし（端末合成で表示）';
    // 合成プログラムの報告（仕事のトラックごとの fps。最後のエラーは、あるときだけ）と、同じキーで複数動いているようなときの印
    const tracks = c.tracks || [];
    const fps = tracks.filter((t) => typeof t.fps === 'number').map((t) => Math.round(t.fps));
    const failed = tracks.find((t) => t.lastError);
    return `サーバ合成 応答あり（合成中 ${c.active}／仕事 ${c.jobs}${fps.length ? `・${fps.join('/')} fps` : ''}）`
      + `${c.multiple ? '・合成プログラムが複数' : ''}${failed ? `・エラー: ${[...failed.lastError].slice(0, 60).join('')}` : ''}`;
  };
  const setStatus = (next) => {
    const warn = next === 'disabled' ? '停止すると、このサーバの演目の配信・視聴のトークンを出さなくなります。' : next === 'draining' ? '縮退中のサーバは、新しいトラックの振り分けに使いません。' : '';
    if (!confirm(`「${s.name}」を「${STATUS_LABELS.server[next]}」にしますか？ ${warn}`)) return;
    run(() => api(`/api/sys/media-servers/${s.id}`, { method: 'PATCH', body: { status: next } }), '状態を変えました。');
  };
  return mark(rowItem({
    title: s.name,
    pills: [s.status !== 'active' ? statusPill('server', s.status) : null, healthPill(st)], // 状態の札は使用中のほか（縮退中・停止）だけ
    meta: [
      el('span', { class: 'mono', text: s.ws_url }),
      `配信中 ${st.live ?? '—'}${s.max_live_programs ? `（同時配信の目安 ${s.max_live_programs}）` : ''}`,
      `演目 ${s.program_count}`,
      `変換キー ${s.has_preview_key ? 'あり' : 'なし'}`,
      composeText(),
      s.fallback_url ? `互換モード ${s.fallback_url}` : '互換モードなし',
      `使えるテナント: ${s.tenants.map((t) => `${t.slug}${t.isDefault ? '（既定）' : ''}`).join('・') || 'なし'}`,
      s.note ? `メモ: ${s.note}` : null,
      result,
    ],
    actions: [btn('疎通確認', test, 'btn ghost small go')],
    details: () => serverForm(s),
    detailsLabel: '変更',
    ...remember(`server:${s.id}`),
    more: [
      // 状態（使用中・縮退中・停止）の切り替え
      ...Object.keys(STATUS_LABELS.server).filter((k) => k !== s.status).map((k) => ({ label: `「${STATUS_LABELS.server[k]}」にする`, onClick: () => setStatus(k) })),
      { label: s.has_preview_key ? '変換キーを発行し直す' : '変換キーを発行', onClick: issueKey },
      { label: s.has_compose_key ? '合成キーを発行し直す' : '合成キーを発行', onClick: issueComposeKey },
      ...(s.has_compose_key ? [{ label: '合成キーを消す', onClick: removeComposeKey }] : []),
      {
        label: '削除',
        danger: true,
        onClick: () => {
          if (!confirm(`「${s.name}」を削除しますか？（テナントに許可しているサーバは消せません）`)) return;
          run(() => api(`/api/sys/media-servers/${s.id}`, { method: 'DELETE' }), '削除しました。');
        },
      },
    ],
    attrs: { 'data-media-server': s.id },
  }), s.id);
}

/** 中継サーバの変更の欄（行を開いて出す。API Secret は空なら変えない） */
function serverForm(s) {
  const f = {
    name: input(s.name, { maxlength: '40' }),
    wsUrl: input(s.ws_url, { type: 'url' }),
    apiUrl: input(s.api_url, { type: 'url' }),
    apiKey: input(s.api_key, { autocomplete: 'off' }),
    apiSecret: input('', { type: 'password', autocomplete: 'new-password', placeholder: '変えるときだけ' }),
    fallbackUrl: input(s.fallback_url || '', { type: 'url' }),
    maxLivePrograms: input(s.max_live_programs ?? '', { type: 'number', min: '1', max: '1000' }),
    note: input(s.note || '', { maxlength: '200' }),
  };
  const close = () => {
    if (state.open === `server:${s.id}`) state.open = null;
    const row = $('s-servers').querySelector(`[data-media-server="${s.id}"]`);
    if (row && row._close) row._close();
  };
  return [
    el('div', { class: 'form-grid two' }, [
      field('名前', f.name), field('接続 URL', f.wsUrl), field('API URL', f.apiUrl), field('API Key', f.apiKey),
      field('API Secret（空なら変えない）', f.apiSecret), field('互換モードの受け口（空ならなし）', f.fallbackUrl),
      field('同時配信の目安（空ならなし）', f.maxLivePrograms), field('メモ', f.note),
    ]),
    el('div', { class: 'row' }, [
      btn('保存', () => {
        const body = {
          name: f.name.value.trim(), wsUrl: f.wsUrl.value.trim(), apiUrl: f.apiUrl.value.trim(), apiKey: f.apiKey.value.trim(),
          fallbackUrl: f.fallbackUrl.value.trim() || null, maxLivePrograms: f.maxLivePrograms.value === '' ? null : Number(f.maxLivePrograms.value),
          note: f.note.value.trim(),
        };
        if (f.apiSecret.value.trim()) body.apiSecret = f.apiSecret.value.trim();
        run(async () => {
          const r = await api(`/api/sys/media-servers/${s.id}`, { method: 'PATCH', body });
          if (state.open === `server:${s.id}`) state.open = null; // 保存したら閉じる
          return r;
        }, '中継サーバを変更しました。');
      }, 'btn small'),
      btn('やめる', close),
    ]),
  ];
}

async function createServer() {
  const v = (id) => $(id).value.trim();
  const body = {
    name: v('s-m-name'), wsUrl: v('s-m-ws'), apiKey: v('s-m-key'), apiSecret: v('s-m-secret'),
    ...(v('s-m-api') ? { apiUrl: v('s-m-api') } : {}),
    ...(v('s-m-fb') ? { fallbackUrl: v('s-m-fb') } : {}),
    ...(v('s-m-max') ? { maxLivePrograms: Number(v('s-m-max')) } : {}),
    ...(v('s-m-note') ? { note: v('s-m-note') } : {}),
  };
  const ok = await run(async () => {
    const res = await api('/api/sys/media-servers', { method: 'POST', body });
    state.fresh = res.mediaServer && res.mediaServer.id;
    return res;
  }, `中継サーバ「${body.name}」を登録しました。疎通確認をして、テナントに許可してください。`);
  if (ok) {
    for (const id of ['s-m-name', 's-m-ws', 's-m-api', 's-m-key', 's-m-secret', 's-m-fb', 's-m-max', 's-m-note']) $(id).value = '';
    $('s-m-new').open = false;
  }
}

// ===== アカウント =====
async function loadUsers() {
  state.users = (await api(`/api/sys/users?q=${enc(state.query)}`)).users;
  renderUsers();
}

function renderUsers() {
  $('s-users').replaceChildren(rowList(state.users.map(userRow), '見つかりません。'));
}

function userRow(u) {
  const more = [];
  // サーバ管理者は画面から停止できない（CLI で）。回復リンクはサーバ管理者・停止中の人には出せない（03 §12.2。押すと断られるので出さない）
  if (!u.isServerAdmin) {
    more.push(u.status === 'active'
      ? {
        label: '停止',
        onClick: () => {
          if (!confirm(`${u.nickname} を停止しますか？ ログイン中の端末もすべてログアウトされます。`)) return;
          userAction(() => api(`/api/sys/users/${u.id}`, { method: 'PATCH', body: { status: 'disabled' } }), '停止しました。');
        },
      }
      : { label: '再開', onClick: () => userAction(() => api(`/api/sys/users/${u.id}`, { method: 'PATCH', body: { status: 'active' } }), '再開しました。') });
  }
  if (!u.isServerAdmin && u.status === 'active') {
    more.push({
      label: '回復リンクを発行',
      onClick: async () => {
        if (!confirm(`${u.nickname} の回復リンクを発行しますか？`)) return;
        const r = await call(() => api(`/api/sys/users/${u.id}/recovery-link`, { method: 'POST' }));
        if (r) {
          showOnce($('s-secret'), {
            title: `${u.nickname} の回復リンク（有効期限 ${fmtDateTime(r.expiresAt)}）`, items: [{ label: '回復リンク', value: r.url }],
            note: 'この表示は 1 回だけです。本人に、対面・電話など本人と確かめられる手段で渡してください。',
          });
        }
      },
    });
  }
  return rowItem({
    title: u.nickname,
    pills: [u.status !== 'active' ? statusPill('user', u.status) : null, u.isServerAdmin ? pill('サーバ管理者', 'role') : null],
    meta: [
      emailView(u.email, u.emailIdpVerified),
      `所属: ${u.memberships.map((m) => `${m.slug}（${STATUS_LABELS.member[m.status] || m.status}）`).join('・') || 'なし'}`,
      `作成 ${fmtDateTime(u.createdAt)}`,
      `最終ログイン ${fmtDateTime(u.lastLoginAt)}`,
    ],
    more: more.length ? more : null,
    attrs: { 'data-user': u.id },
  });
}

const userAction = runner(say, () => loadUsers());

// ===== サーバの設定 =====
async function loadSettings() {
  state.settings = await api('/api/sys/settings');
  applySettings();
}

/** 読み込んだ値を欄に出す（「元に戻す」も） */
function applySettings() {
  const s = state.settings;
  if (!s) return;
  $('s-site').value = s.siteTitle || '';
  $('s-terms').value = s.terms || '';
  $('s-privacy').value = s.privacyPolicy || '';
  $('s-notice').value = s.defaultPosterNotice || '';
  // 読み込むまでは保存・ひな形を押せない（読み込みが入力を上書きしたり、空の欄で保存して消したりしないように）
  settingsBar.saveButton.disabled = false;
  for (const id of ['s-terms-template', 's-privacy-template']) $(id).disabled = false;
  settingsBar.hide();
}

const saveRun = runner(say, loadSettings);
async function saveSettings() {
  const v = (id) => $(id).value;
  return saveRun(() => api('/api/sys/settings', {
    method: 'PATCH',
    body: {
      siteTitle: v('s-site').trim() || null, terms: v('s-terms').trim() ? v('s-terms') : null,
      privacyPolicy: v('s-privacy').trim() ? v('s-privacy') : null, defaultPosterNotice: v('s-notice').trim() ? v('s-notice') : null,
    },
  }), 'サーバの設定を保存しました。');
}

/** 利用規約・プライバシーポリシーのひな形を読み込む（public/legal/*-template.txt。保存はしない。W13） */
async function loadTemplate(name, box) {
  if (box.value.trim() && !confirm('入力中の文面を、ひな形で置き換えますか？（保存するまでは変わりません）')) return;
  try {
    const res = await fetch(`/legal/${name}-template.txt`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    box.value = await res.text();
    settingsBar.show(); // 欄の値を変えた（input は起きないので帯を出す）
    say('ひな形を読み込みました。', false);
  } catch (e) {
    say(`ひな形を読み込めません: ${e.message}`);
  }
}

async function main() {
  applyTheme();
  // メトリクスは、その区分を開いている間だけ読み直す（07 §18.4）
  const metrics = createMetricsView($('s-metrics'), say);
  tabs($('s-tabs'), SECTIONS.map((s) => ({ ...s, node: $(`tab-${s.id}`) })), {
    onShow: (id) => (id === 'metrics' ? metrics.start() : metrics.stop()),
  });
  for (const box of document.querySelectorAll('details.create-box')) wireCreateBox(box);
  settingsBar = saveBar($('s-settings-form'), { onSave: saveSettings, onReset: applySettings, saveId: 's-settings-save', disabled: true });
  $('s-settings-form').appendChild(settingsBar.node);
  $('s-t-create').addEventListener('click', createTenant);
  $('s-m-create').addEventListener('click', createServer);
  $('s-u-search').addEventListener('click', () => { state.query = $('s-u-q').value.trim(); userAction(() => Promise.resolve()); });
  $('s-u-q').addEventListener('keydown', (e) => { if (isEnterKey(e)) $('s-u-search').click(); });
  $('s-terms-template').addEventListener('click', () => loadTemplate('terms', $('s-terms')));
  $('s-privacy-template').addEventListener('click', () => loadTemplate('privacy', $('s-privacy')));
  try {
    state.me = await api('/api/me');
    await Promise.all([reloadAll(), loadUsers(), loadSettings(), renderSso($('s-sso'), say)]);
  } catch (e) {
    say(failText(e));
  }
}

main();
